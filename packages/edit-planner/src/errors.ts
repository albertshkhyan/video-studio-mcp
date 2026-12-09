export class PlanError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "PlanError";
  }
}
