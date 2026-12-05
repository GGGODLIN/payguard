import type { CasePublicFacts } from "../core/types.js";

export interface ReadoutChunk {
  chunkId: number;
  text: string;
}

function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildReadoutChunks(facts: CasePublicFacts): ReadoutChunk[] {
  return [
    {
      chunkId: 0,
      text: `Verification details for ${facts.vendorName}, invoice ${facts.invoiceId}.`,
    },
    {
      chunkId: 1,
      text: `Amount ${facts.amountUsd}, changing payout bank account from ending ${facts.oldBankLast4} to ending ${facts.newBankLast4}.`,
    },
    {
      chunkId: 2,
      text: `Requested by ${facts.requesterName}. Press 1 to enter your 4-digit verification PIN, press 2 to defer for a later callback, or press 9 to freeze this change.`,
    },
  ];
}

export function buildDynamicHints(facts: CasePublicFacts): string {
  return [
    facts.vendorName,
    facts.invoiceId,
    facts.requesterName,
    "PayGuard",
    "wire transfer",
    "ACH",
    "bank account",
    "freeze",
    "callback",
  ].join(", ");
}

export function buildDeterministicFallback(facts: CasePublicFacts): string {
  return `For ${facts.vendorName} invoice ${facts.invoiceId}, amount ${facts.amountUsd}, changing bank account ending ${facts.oldBankLast4} to ${facts.newBankLast4}. Press 1 to enter your 4-digit PIN, press 2 to defer, or press 9 to freeze.`;
}

/**
 * Matches spoken prefix strictly against ordered full chunk boundaries starting at activeChunkId.
 * Returns the next chunkId to resume from only when one or more complete chunks were spoken in order;
 * returns null on empty, partial, or ambiguous prefixes so the caller cleanly replays activeChunkId.
 */
export function resolveInterruptedChunk(
  chunks: ReadoutChunk[],
  activeChunkId: number,
  utteranceUntilInterrupt: unknown,
): number | null {
  if (typeof utteranceUntilInterrupt !== "string") {
    return null;
  }
  let remaining = normalizeText(utteranceUntilInterrupt);
  if (remaining.length === 0) {
    return null;
  }

  let lastCompletedChunk: number | null = null;
  const startIdx = Math.max(0, Math.min(activeChunkId, chunks.length - 1));
  for (let i = startIdx; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!chunk) continue;
    const target = normalizeText(chunk.text);
    if (target.length === 0) continue;

    if (remaining === target) {
      lastCompletedChunk = chunk.chunkId;
      remaining = "";
      break;
    }
    if (remaining.startsWith(`${target} `)) {
      lastCompletedChunk = chunk.chunkId;
      remaining = remaining.slice(target.length + 1).trim();
      continue;
    }
    break;
  }

  if (lastCompletedChunk === null) {
    return null;
  }
  return Math.min(lastCompletedChunk + 1, chunks.length - 1);
}
