import type { BankStatementTransaction } from './bank_statement.ts';

// an existing transaction which can be used as the template of a new one
export interface SuggestionCandidate<T> {
    readonly time: number;
    readonly signedAmount: number;
    readonly comment: string;
    readonly inSameAccount: boolean;
    // the statement transaction which is already matched with this one
    readonly bankTransaction?: BankStatementTransaction;
    readonly source: T;
}

interface TextKey {
    readonly key: string;
    readonly words: string[];
}

const MIN_WORD_LENGTH: number = 3;
// words which do not identify the merchant
const IGNORED_WORDS: Set<string> = new Set(['com', 'www', 'doo', 'the', 'and', 'slovenia', 'slovenija', 'ljubljana']);
const ACCOUNT_NUMBER_PATTERN: RegExp = /\b[A-Z]{2}\d{13,32}\b/;
// banks shorten the family name of people, like "JANE D."
const SHORTENED_PERSON_NAME_PATTERN: RegExp = /^\S+(\s\S+)?\s\p{L}\.$/u;

const textKeyCache: Map<string, TextKey> = new Map();

// removes everything that differs between payments to the same merchant, like the case, accents, store and invoice numbers
function getTextKey(text: string): TextKey {
    const cachedKey = textKeyCache.get(text);

    if (cachedKey) {
        return cachedKey;
    }

    const allWords = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => !!word);
    const words = allWords.filter(word => word.length >= MIN_WORD_LENGTH && !/\p{N}/u.test(word) && !IGNORED_WORDS.has(word));
    const textKey: TextKey = {
        key: (words.length ? words : allWords).join(' '),
        words: words
    };

    textKeyCache.set(text, textKey);
    return textKey;
}

// a company is identified by its name, but the purpose of a payment to a person is only known from the description
function getCompanyKey(transaction: BankStatementTransaction): string {
    const accountNumber = ACCOUNT_NUMBER_PATTERN.exec(transaction.counterparty);

    if (!accountNumber || transaction.directionUncertain) {
        return '';
    }

    const name = transaction.counterparty.replace(accountNumber[0], '').trim();
    return SHORTENED_PERSON_NAME_PATTERN.test(name) ? '' : getTextKey(name).key;
}

function isCardPayment(transaction: BankStatementTransaction): boolean {
    return !transaction.counterparty || transaction.counterparty === transaction.description;
}

function getStatementSimilarity(a: BankStatementTransaction, b: BankStatementTransaction): number {
    const companyA = getCompanyKey(a);
    const isSameCompany = !!companyA && companyA === getCompanyKey(b);
    const descriptionA = getTextKey(a.description).key;
    const isSameDescription = !!descriptionA && descriptionA === getTextKey(b.description).key;
    const isSameCounterparty = getTextKey(a.counterparty).key === getTextKey(b.counterparty).key;

    if (isSameDescription && isSameCounterparty) {
        return 5;
    } else if (isSameCompany) {
        return 4;
    } else {
        return 0;
    }
}

function isWordsIncluded(words: string[], allWords: string[]): boolean {
    return words.length > 0 && words.every(word => allWords.includes(word));
}

function getCommentSimilarity(transaction: BankStatementTransaction, comment: string): number {
    const commentKey = getTextKey(comment);
    const descriptionKey = getTextKey(transaction.description);

    if (!commentKey.key) {
        return 0;
    }

    if (commentKey.key === descriptionKey.key && (isCardPayment(transaction) || descriptionKey.words.length > 1)) {
        return 3;
    }

    const merchantWords = isCardPayment(transaction) ? descriptionKey.words : (getCompanyKey(transaction) ? getTextKey(transaction.counterparty).words : []);

    if (isWordsIncluded(merchantWords, commentKey.words)) {
        return 2;
    }

    // a shorter name in the comment, like "Shop" for "Shop City"
    if (commentKey.words[0] === merchantWords[0] && isWordsIncluded(commentKey.words, merchantWords)) {
        return 1;
    }

    return 0;
}

// finds the most recent of the most similar transactions having the same direction
export function findSuggestion<T>(transaction: BankStatementTransaction, candidates: SuggestionCandidate<T>[]): SuggestionCandidate<T> | undefined {
    if (transaction.directionUncertain) {
        return undefined;
    }

    let best: SuggestionCandidate<T> | undefined = undefined;
    let bestScore = 0;

    for (const candidate of candidates) {
        if (Math.sign(candidate.signedAmount) !== Math.sign(transaction.signedAmount)) {
            continue;
        }

        const similarity = Math.max(
            candidate.bankTransaction ? getStatementSimilarity(transaction, candidate.bankTransaction) : 0,
            getCommentSimilarity(transaction, candidate.comment)
        );

        if (!similarity) {
            continue;
        }

        const score = similarity * 2 + (candidate.inSameAccount ? 1 : 0);

        if (!best || score > bestScore || (score === bestScore && candidate.time > best.time)) {
            best = candidate;
            bestScore = score;
        }
    }

    return best;
}
