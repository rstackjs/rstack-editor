import { makeSecret } from './secret-types';

// The inferred type `SecretToken` never appears in this file's syntax;
// `local/no-secret-token` can only fire via Go's `rslint/typeService`.
export const secret = makeSecret();
