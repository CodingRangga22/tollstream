/**
 * Canned answer for the mock model: about 330 words with no repeated passage, so a 300-token demo reads
 * as one continuous answer. Nothing here calls a real model and no API key is involved.
 */
const ANSWER =
  "Pay-per-token billing means a customer pays for the exact amount of text a model produces, not for a flat monthly plan. " +
  "On a card network that is awkward, because each tiny charge costs more in fees than the words are worth. " +
  "A payment channel removes that problem by moving the many small payments off the blockchain. " +
  "The buyer locks a deposit in a channel contract once. After that, nothing touches the chain until the session ends. " +
  "While the answer streams, the buyer signs short cumulative promises. " +
  "Each promise says: in total, I owe this much so far. " +
  "Because every promise replaces the previous one, only the largest matters, and a lost message costs nothing. " +
  "The seller checks the signature locally, which takes microseconds and needs no network call. " +
  "To stay safe, the seller never runs far ahead of the last promise it holds. " +
  "That head start is called the credit window. " +
  "If the buyer goes quiet, the window fills up, the stream pauses, and the seller risks no more than a few dozen tokens. " +
  "When a fresh promise arrives, the stream simply continues from where it stopped. " +
  "At the end, the seller submits the highest promise to the channel contract. " +
  "The contract pays the seller that amount and returns the rest of the deposit to the buyer in the same transaction. " +
  "So a session with thousands of payments needs only two transactions: one to open and one to settle. " +
  "If the seller disappears, the buyer can start a refund timer and recover the deposit after the waiting period. " +
  "An autonomous agent adds one more worry: it can be tricked, or it can simply loop. " +
  "That is why the agent here does not hold the funds directly. " +
  "It spends from a smart account whose policies decide which providers may be paid and how large a single deposit may be. " +
  "A stolen agent key therefore cannot pay a stranger or move funds out directly. " +
  "Policies do not make the agent wise, they only bound the damage. " +
  "None of this text came from a language model. " +
  "It is a fixed script served by a deterministic mock, so the demo runs without any API key and every run streams the same words. " +
  "The metering, the signatures, the pause and the settlement are real, and they happen on the Stellar test network with a test dollar that has no value. " +
  "Swapping in a real model would change only the source of the tokens, because the gateway counts and prices whatever it streams. " +
  "Enjoy the stream, and notice how the meter keeps pace with every word.";

const WORDS = ANSWER.split(" ");

/** Deterministic token stream: the same words every time, wrapping around only past the end of the script. */
export function* mockModel(maxTokens: number, skip = 0): Generator<string> {
  for (let i = 0; i < maxTokens; i++) {
    yield (WORDS[(i + skip) % WORDS.length] ?? "") + " ";
  }
}
