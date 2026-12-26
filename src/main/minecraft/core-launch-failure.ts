// Private launcher context. Do not serialize the command line into logs or IPC reports.
export class CoreLaunchFailure extends Error {
  readonly #javaExecutable?: string;

  constructor(message: string, executable?: string, options?: ErrorOptions) {
    super(message, options);
    if (executable && /[\\/]javaw?\.exe$/i.test(executable)) {
      this.#javaExecutable = executable;
    }
  }

  get javaExecutable(): string | undefined {
    return this.#javaExecutable;
  }
}
