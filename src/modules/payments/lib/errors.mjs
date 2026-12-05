// Ошибки платёжного модуля: код (машиночитаемый), HTTP-статус, детали.
export class PaymentError extends Error {
  constructor(code, message, statusCode = 400, details = undefined) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
    this.statusCode = statusCode;
    if (details !== undefined) this.details = details;
    this.extra = { code, ...(details !== undefined ? { details } : {}) }; // ядро добавляет extra в JSON ответа
  }
  toJSON() {
    return { code: this.code, error: this.message, ...(this.details !== undefined ? { details: this.details } : {}) };
  }
}

export const perr = (code, message, statusCode, details) => new PaymentError(code, message, statusCode, details);
