/**
 * The RClone Crypt cipher on a web worker, so that large files do not block the app.
 *
 * One worker is faster than any network or vault it serves, and every further one costs 30 to
 * 50 MB of memory on an iPad. The worker has one message handler, and answers are matched to
 * calls by id. A MessageChannel per call (the former design) is garbage collected only after it
 * is closed, and it kept every decrypted file in memory until the app restarted.
 */

export interface CipherRequest {
  id: number;
  action:
    | "prepare"
    | "encryptName"
    | "decryptName"
    | "encryptContent"
    | "decryptContent";
  password?: string;
  name?: string;
  content?: ArrayBuffer;
}

export interface CipherAnswer {
  id: number;
  name?: string;
  content?: ArrayBuffer;
  /** Set when the request failed. */
  error?: string;
}

interface WaitingCall {
  resolve: (answer: CipherAnswer) => void;
  reject: (error: Error) => void;
}

export class CipherRclone {
  private lastId = 0;
  private readonly waiting = new Map<number, WaitingCall>();
  private ready?: Promise<CipherAnswer>;
  private closed = false;

  constructor(
    private readonly password: string,
    private readonly worker: Worker
  ) {
    worker.onmessage = (event: MessageEvent<CipherAnswer>) => {
      const answer = event.data;
      const call = this.waiting.get(answer.id);
      this.waiting.delete(answer.id);
      if (answer.error === undefined) {
        call?.resolve(answer);
      } else {
        call?.reject(new Error(answer.error));
      }
    };
    worker.onerror = (event) =>
      this.failWaiting(`the cipher worker failed: ${event.message}`);
    worker.onmessageerror = () =>
      this.failWaiting("the cipher worker sent an unreadable answer");
  }

  close() {
    this.closed = true;
    this.worker.terminate();
    this.failWaiting("the cipher is closed");
  }

  async encryptName(name: string): Promise<string> {
    return (await this.call({ action: "encryptName", name })).name!;
  }

  async decryptName(name: string): Promise<string> {
    return (await this.call({ action: "decryptName", name })).name!;
  }

  /** Takes over `content`: the buffer is empty afterwards. */
  async encryptContent(content: ArrayBuffer): Promise<ArrayBuffer> {
    return (await this.call({ action: "encryptContent", content }, [content]))
      .content!;
  }

  /** Takes over `content`: the buffer is empty afterwards. */
  async decryptContent(content: ArrayBuffer): Promise<ArrayBuffer> {
    return (await this.call({ action: "decryptContent", content }, [content]))
      .content!;
  }

  private async call(
    request: Omit<CipherRequest, "id">,
    transfer: Transferable[] = []
  ): Promise<CipherAnswer> {
    this.ready ??= this.post({ action: "prepare", password: this.password });
    await this.ready;
    return await this.post(request, transfer);
  }

  private post(
    request: Omit<CipherRequest, "id">,
    transfer: Transferable[] = []
  ): Promise<CipherAnswer> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        throw new Error("the cipher is closed");
      }
      const id = ++this.lastId;
      this.worker.postMessage({ ...request, id }, transfer);
      this.waiting.set(id, { resolve, reject });
    });
  }

  private failWaiting(message: string) {
    const calls = [...this.waiting.values()];
    this.waiting.clear();
    for (const call of calls) {
      call.reject(new Error(message));
    }
  }
}
