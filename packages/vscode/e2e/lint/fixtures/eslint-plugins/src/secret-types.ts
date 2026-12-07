export interface SecretToken {
  readonly secret: number;
}

export function makeSecret(): SecretToken {
  return { secret: 42 };
}
