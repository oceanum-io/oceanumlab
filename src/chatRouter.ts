import { ISettingRegistry } from '@jupyterlab/settingregistry';
import {
  aiBackendUrl,
  canSignIn,
  resolveAiCredential,
  signInToken,
  type AuthCommands
} from './aiBackend';
import type { Progress } from './progress';
import { readSse } from './sse';
import type { ObservedRun } from './notebookRun';
import type { INotebookSnapshot } from './notebookContext';
import { formatNotebookCells } from './notebookContext';

/** One thing the backend asks us to place in the notebook. */
export interface Block {
  type: 'code' | 'markdown';
  content: string;
}

/**
 * What `/api/chat` answers with: one message, plus anything to place.
 *
 * This replaced a discriminated union of text/code/markdown responses
 * (OCE-173). The union was exclusive, so the backend could not send a markdown
 * table AND the query that produced it — it had to drop one. `message` is what
 * goes in the chat window; `blocks` is what goes in the notebook, in order.
 *
 * `message` is always present now. On the old markdown variant it was optional,
 * which is why the handoff used to fall back to 'Added markdown to notebook.'
 */
export interface OceanumResponse {
  message: string;
  blocks: Block[];
  /**
   * Replies to offer when `message` is a clarifying question, each a complete
   * request to send unchanged. Absent from an older backend.
   */
  choices?: string[];
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface RouteResult {
  response: OceanumResponse;
  hasCodeCellSelected: boolean;
}

export class ChatRouterError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = 'ChatRouterError';
  }
}

/**
 * Check the body is the shape we expect before anything reads it.
 *
 * A bare `as OceanumResponse` cast used to be enough because the shape had not
 * changed since the extension was written. It has now (OCE-173), and an
 * extension pinned to one contract will meet a backend serving the other during
 * any deploy where the two are not released together: the old body has no
 * `blocks`, so `response.blocks.length` throws deep inside the handoff and the
 * user sees nothing happen. One check turns that into the error the chat window
 * already knows how to show.
 */
function asOceanumResponse(data: unknown): OceanumResponse {
  const body = data as Partial<OceanumResponse> | null;
  if (
    !body ||
    typeof body.message !== 'string' ||
    !Array.isArray(body.blocks)
  ) {
    throw new ChatRouterError(
      'Unexpected response from the AI backend. It may be running an ' +
        'incompatible version of the chat API.'
    );
  }
  return {
    message: body.message,
    blocks: body.blocks,
    choices: Array.isArray(body.choices)
      ? body.choices.filter(choice => typeof choice === 'string')
      : undefined
  };
}

export class ChatRouter {
  /**
   * @param _commands Where the host's Oceanum.io sign-in is asked for, when
   *   there is no pasted Datamesh token.
   * @param _notebook What the conversation's notebook holds -- the one its
   *   answers are placed in -- or null if there is nothing to send. Asked on
   *   every request, so it follows the conversation rather than whichever tab
   *   happens to be active.
   */
  constructor(
    private _settings: ISettingRegistry.ISettings,
    private _commands: AuthCommands,
    private _notebook: () => Promise<INotebookSnapshot | null>,
    /**
     * The Oceanum AI backend's address: the signed-in deployment's, or empty for the
     * production default. Deployment configuration, not a setting -- a user-editable
     * address is somewhere to send the user's credential.
     */
    private _backend: () => string = () => ''
  ) {}

  async route(
    prompt: string,
    chatHistory: ChatMessage[] = [],
    signal?: AbortSignal,
    onProgress?: (progress: Progress) => void
  ): Promise<RouteResult> {
    const { payload, isCodeCell, context } = await this._gather(
      prompt,
      chatHistory
    );
    const data = await this._send('/api/chat', payload, signal, onProgress);
    return {
      response: asOceanumResponse(data),
      hasCodeCellSelected: isCodeCell && context.trim().length > 0
    };
  }

  /**
   * The notebook half of the execute loop: the code ran in the user's own
   * kernel, here is what happened, what next? Same context as `route`, plus
   * every run so far, so the agent sees the whole chain it is continuing.
   */
  async observe(
    prompt: string,
    chatHistory: ChatMessage[],
    runs: ObservedRun[],
    signal?: AbortSignal,
    onProgress?: (progress: Progress) => void
  ): Promise<OceanumResponse> {
    const { payload } = await this._gather(prompt, chatHistory);
    const data = await this._send(
      '/api/chat/observe',
      { ...payload, runs },
      signal,
      onProgress
    );
    return asOceanumResponse(data);
  }

  private async _gather(
    prompt: string,
    chatHistory: ChatMessage[]
  ): Promise<{ payload: ChatPayload; isCodeCell: boolean; context: string }> {
    let context = '';
    let isCodeCell = false;
    let notebookCells: string[] = [];

    try {
      const snapshot = await this._notebook();
      if (snapshot) {
        notebookCells = formatNotebookCells(snapshot.cells);
        // Answers are placed in this same notebook, so its selected cell is
        // the one a code answer may replace.
        if (snapshot.selected) {
          context = snapshot.selected.source;
          isCodeCell = snapshot.selected.isCode;
        }
      }
    } catch {
      // context is optional — never throw
    }

    // Build payload with all context
    const payload: ChatPayload = { prompt };

    if (context) {
      if (isCodeCell) {
        payload.codeContext = context;
      } else {
        payload.context = context;
      }
    }

    // Include chat history (excluding the current prompt which is already in 'prompt')
    if (chatHistory.length > 0) {
      payload.chatHistory = chatHistory;
    }

    // Include the conversation's notebook cells
    if (notebookCells.length > 0) {
      payload.notebookCells = notebookCells;
    }

    return { payload, isCodeCell, context };
  }

  private async _send(
    path: string,
    payload: unknown,
    signal?: AbortSignal,
    onProgress?: (progress: Progress) => void
  ): Promise<unknown> {
    // Resolved per request, not once: the sign-in token refreshes, and the
    // user can sign in, sign out or paste a token between two requests.
    const credential = await resolveAiCredential(
      this._settings.get('datameshToken').composite,
      signInToken(this._commands)
    );
    if (!credential) {
      throw new ChatRouterError(
        canSignIn(this._commands)
          ? 'Not signed in. Sign in to Oceanum.io to use Oceanum AI, or set a Datamesh token in Settings → Oceanum.io.'
          : 'Datamesh token not configured. Set your token in Settings → Oceanum.io.'
      );
    }
    const backend = aiBackendUrl(this._backend());

    let response: Response;
    try {
      response = await fetch(`${backend}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...credential.headers,
          // Ask for the streamed form only when someone is listening. The
          // server requires the media type to be NAMED -- a wildcard never
          // selects it -- so omitting this is what keeps the plain JSON path
          // byte-identical to what it always was.
          ...(onProgress ? { Accept: 'text/event-stream' } : {})
        },
        body: JSON.stringify(payload),
        signal
      });
    } catch (err) {
      // The user pressed Stop. Not a failure, and not "could not reach"; the
      // caller checks `signal.aborted` and stays quiet.
      if (signal?.aborted) {
        throw err;
      }
      throw new ChatRouterError(
        `Could not reach Oceanum AI backend at ${backend}. Is it running?`
      );
    }

    if (response.status === 401) {
      let message = 'Invalid or expired Datamesh token.';
      if (credential.source === 'sign-in') {
        message =
          'Your Oceanum.io sign-in was not accepted. Sign in to Oceanum.io again.';
      } else if (canSignIn(this._commands)) {
        // A pasted token wins over the sign-in, so say how to fall back to it.
        message +=
          ' Update it, or clear it to use your Oceanum.io sign-in, in Settings → Oceanum.io.';
      }
      throw new ChatRouterError(message, 401);
    }

    if (!response.ok) {
      let detail = '';
      try {
        const body = await response.json();
        detail = body.detail ?? JSON.stringify(body);
      } catch {
        detail = response.statusText;
      }
      throw new ChatRouterError(`Backend error: ${detail}`, response.status);
    }

    // Stop can also land while the body is still being read; that rejects
    // here, not in the fetch above, and the caller treats it the same way.
    if (onProgress && isEventStream(response)) {
      return this._drain(response, onProgress, signal);
    }
    return response.json();
  }

  /**
   * Read the streamed form, reporting progress, and return the final answer.
   *
   * The `done` event is authoritative: the events before it are for the user
   * to look at, not for the client to reassemble. Anything else and a client
   * that missed a frame would silently answer with less than the agent said.
   */
  private async _drain(
    response: Response,
    onProgress: (progress: Progress) => void,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!response.body) {
      // A proxy buffered the whole response, or this runtime has no
      // ReadableStream. Either way there is nothing to stream; the body is
      // still the answer, so fall back rather than fail.
      return response.json();
    }

    let answer: unknown;
    try {
      for await (const event of readSse(response.body, signal)) {
        if (event.event === 'status') {
          const data = parseJson<Progress>(event.data);
          if (data?.phase) {
            onProgress(data);
          }
        } else if (event.event === 'done') {
          answer = parseJson<unknown>(event.data);
        } else if (event.event === 'error') {
          const data = parseJson<{ detail?: string; status_code?: number }>(
            event.data
          );
          // The status was 200 before this could happen, so the failure travels
          // in the frame and there was nothing for the check above to throw on.
          throw new ChatRouterError(
            `Backend error: ${data?.detail ?? 'the request failed'}`,
            data?.status_code
          );
        }
      }
    } catch (err) {
      // Stop fails the read with an AbortError, which the caller reports as
      // Stop, and an `error` event is already the chat's error. Anything else
      // is the connection going away mid-answer -- a redeploy, the network --
      // which fetch reports as a bare TypeError ("terminated"). Left as it
      // was, it reached the command as unexpected and the chat showed nothing.
      if (signal?.aborted || err instanceof ChatRouterError) {
        throw err;
      }
      throw new ChatRouterError(
        'The connection to Oceanum AI was lost before the response was complete.'
      );
    }

    if (answer === undefined) {
      // The stream ended without its terminal event -- a dropped connection,
      // or a proxy closing a response that looked idle. Treated as a failure
      // rather than a partial answer, which is indistinguishable from a
      // complete one once it reaches the chat.
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      throw new ChatRouterError('The response ended before it was complete.');
    }
    return answer;
  }
}

function isEventStream(response: Response): boolean {
  return (
    response.headers.get('content-type')?.includes('text/event-stream') ?? false
  );
}

/** Parse one event's data, returning null rather than throwing: a malformed
 * frame should cost a progress update, not the answer. */
function parseJson<T>(data: string): T | null {
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
}

interface ChatPayload {
  prompt: string;
  context?: string;
  codeContext?: string;
  chatHistory?: ChatMessage[];
  notebookCells?: string[];
}
