import { describe, expect, it } from 'vitest';

import type { TextualYearMonthDay } from '@/core/datetime.ts';
import type { BankStatementTransaction } from '@/lib/bank_statement.ts';
import { type SuggestionCandidate, findSuggestion } from '@/lib/bank_statement_suggestion.ts';

const COMPANY = 'EXAMPLE TELECOM D.O.O. SI56000000000000000';

function bank(description: string, counterparty: string = description, signedAmount: number = -100, directionUncertain: boolean = false): BankStatementTransaction {
    const date = '2001-05-01' as TextualYearMonthDay;
    return { index: 0, currency: 'EUR', valueDate: date, bookingDate: date, bankTransactionId: '', counterparty, description, signedAmount, directionUncertain };
}

function past(source: string, time: number, comment: string, bankTransaction?: BankStatementTransaction, signedAmount: number = -100, inSameAccount: boolean = true): SuggestionCandidate<string> {
    return { source, time, comment, bankTransaction, signedAmount, inSameAccount };
}

function suggest(transaction: BankStatementTransaction, ...candidates: SuggestionCandidate<string>[]): string | undefined {
    return findSuggestion(transaction, candidates)?.source;
}

describe('findSuggestion', () => {
    it('uses the matched statement row even if the comment is different, ignoring store numbers', () => {
        expect(suggest(bank('MARKET-XY 11'), past('a', 1, 'food for the weekend', bank('MARKET-XY 22')))).toBe('a');
    });

    it('uses the most recent one of equally similar transactions', () => {
        expect(suggest(bank('MARKET 1'), past('new', 9, '', bank('MARKET 3')), past('old', 1, '', bank('MARKET 2')))).toBe('new');
    });

    it('prefers a matched statement row over a similar comment', () => {
        expect(suggest(bank('Market'), past('matched', 1, 'x', bank('Market')), past('comment', 9, 'Market'))).toBe('matched');
    });

    it('finds the merchant in old comments, in both directions and without accents', () => {
        expect(suggest(bank('PEKARNA ČEBELA 12'), past('a', 1, 'pekarna cebela kruh'))).toBe('a');
        expect(suggest(bank('Sportshop City'), past('a', 1, 'Sportshop'))).toBe('a');
        expect(suggest(bank('Sportshop City'), past('a', 1, 'City'))).toBeUndefined();
        expect(suggest(bank('Market'), past('a', 1, 'Supermarket'))).toBeUndefined();
        expect(suggest(bank('Market'), past('a', 1, ''))).toBeUndefined();
    });

    it('does not use a transaction with the opposite direction', () => {
        expect(suggest(bank('Market', 'Market', 100), past('a', 1, 'Market', bank('Market')))).toBeUndefined();
    });

    it('recognizes a company with a different invoice text', () => {
        expect(suggest(bank('Invoice 2', COMPANY), past('a', 1, 'internet', bank('Bill 1', COMPANY)))).toBe('a');
        expect(suggest(bank('Invoice 2', COMPANY), past('a', 1, 'Invoice'))).toBeUndefined();
    });

    it('requires the same description for a person', () => {
        expect(suggest(bank('Dinner', 'JANE D.'), past('a', 1, 'x', bank('Shoes', 'JANE D.')))).toBeUndefined();
        expect(suggest(bank('Dinner', 'JANE D. SI56000000000000000'), past('a', 1, 'x', bank('Shoes', 'JANE D. SI56000000000000000')))).toBeUndefined();
        expect(suggest(bank('Dinner', 'JANE D.'), past('a', 1, 'x', bank('Dinner', 'JANE D.')))).toBe('a');
    });

    it('supports names consisting only of short words', () => {
        expect(suggest(bank('A - 1'), past('a', 1, 'x', bank('A - 1')), past('b', 9, 'x', bank('B - 2')))).toBe('a');
    });

    it('prefers the same account and ignores an uncertain direction', () => {
        expect(suggest(bank('Market'), past('other', 9, 'Market', undefined, -100, false), past('same', 1, 'Market'))).toBe('same');
        expect(suggest(bank('Market', 'Market', -100, true), past('a', 1, 'Market'))).toBeUndefined();
    });
});
