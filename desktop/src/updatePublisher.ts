import { parse } from 'yaml';
import { requirePublisher } from './updatePolicy.ts';

// Keep the parser behind an ESM boundary with a stable named export.
export function verifyUpdatePublisher(source: string) {
  requirePublisher(parse(source)?.publisherName);
}
