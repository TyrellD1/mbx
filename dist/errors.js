export class MbxError extends Error {
    code;
    /** The HTTP status, when Gmail or Google's OAuth server answered with an error. */
    status;
    constructor(code, message, status) {
        super(message);
        this.code = code;
        if (status !== undefined)
            this.status = status;
    }
}
export const usageError = (message) => new MbxError('usage', message);
