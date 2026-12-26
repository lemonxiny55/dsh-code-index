import { createHash } from 'node:crypto'

/** Same digest at extraction and excerpt display; supports arbitrary file bytes. */
export function sourceDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
