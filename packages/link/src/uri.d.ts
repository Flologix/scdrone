export type LinkSpec =
  | { kind: "serial"; path: string; baud: number }
  | { kind: "udpin" | "udpout" | "tcp"; host: string; port: number };
export function parseUri(uri: string): LinkSpec;
