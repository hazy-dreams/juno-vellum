import { tokenize } from "../../../../persistence/embeddings/sparse-tokenize.js";

const NON_SALIENT_RECALL_TERMS = new Set([
  "a",
  "about",
  "and",
  "any",
  "as",
  "asked",
  "being",
  "details",
  "detail",
  "find",
  "for",
  "from",
  "get",
  "give",
  "happened",
  "include",
  "included",
  "including",
  "is",
  "it",
  "me",
  "of",
  "on",
  "or",
  "recipient",
  "referred",
  "relevant",
  "should",
  "tell",
  "that",
  "the",
  "thing",
  "timing",
  "to",
  "was",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
]);

/** The query's words that say something, or all of them when none do. */
export function queryWords(query: string): string[] {
  const words = [...new Set(tokenize(query))];
  const salient = words.filter(
    (word) => word.length >= 2 && !NON_SALIENT_RECALL_TERMS.has(word),
  );
  return (salient.length > 0 ? salient : words).slice(0, 12);
}

/**
 * Scores how much of the query a text holds, from 0 to 1. A word few of the
 * `texts` have counts for more, so sharing "couch" means something and sharing
 * "does" doesn't.
 */
export function rareWordScorer(
  words: readonly string[],
  texts: ReadonlyArray<ReadonlySet<string>>,
): (text: ReadonlySet<string>) => number {
  const weights = words.map((word) => {
    const holders = texts.filter((text) => text.has(word)).length;
    return Math.log(1 + (texts.length + 1) / (holders + 1));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return (text) =>
    words.reduce(
      (sum, word, i) => (text.has(word) ? sum + weights[i] : sum),
      0,
    ) / (total || 1);
}
