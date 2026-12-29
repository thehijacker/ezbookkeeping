import { describe, expect, it } from 'vitest';

import type { TextualYearMonthDay } from '@/core/datetime.ts';

import {
    type BankStatement,
    type BankStatementTransaction,
    type BookTransaction,
    compareBankStatement,
    decodeBankStatement,
    findSimilarBookTransaction,
    parseBankStatement
} from '@/lib/bank_statement.ts';

const HEADER = 'Valuta;Datum valute;Datum knjiženja;ID transakcije;Št. za reklamacijo;Prejemnik / Plačnik;Breme;Dobro;Referenca plačnika;Referenca prejemnika;Opis prejemnika';

function statement(rows: string[], debit: string, credit: string): string {
    return ['Banka:;TEST;;;', '', 'Valuta;Breme;Dobro;', `EUR;${debit};${credit};`, ';;;;', '', HEADER, ...rows, ''].join('\n');
}

function bank(valueDate: string, bookingDate: string, signedAmount: number, directionUncertain: boolean = false): BankStatementTransaction {
    return {
        index: 0, currency: 'EUR', valueDate: valueDate as TextualYearMonthDay, bookingDate: bookingDate as TextualYearMonthDay,
        bankTransactionId: '', counterparty: '', description: '', signedAmount, directionUncertain
    };
}

function book(date: string, signedAmount: number, source: string = ''): BookTransaction<string> {
    return { date: date as TextualYearMonthDay, signedAmount, source };
}

describe('parseBankStatement', () => {
    it('parses debits, credits, thousands separators and both dates', () => {
        const result = parseBankStatement(statement([
            'EUR;05.12.2001;07.12.2001;1;11;SHOP ;1.234,50;;;;Shop',
            'EUR;16.12.2001;16.12.2001;2;22;EMPLOYER;;1.111,11;;;Salary'
        ], '1.234,50', '1.111,11')) as BankStatement;

        expect(result.totalsMatched).toBe(true);
        expect(result.transactions.map(item => item.signedAmount)).toEqual([-123450, 111111]);
        expect(result.transactions[0]).toMatchObject({ valueDate: '2001-12-05', bookingDate: '2001-12-07', counterparty: 'SHOP', description: 'Shop', bankTransactionId: '1' });
    });

    it('marks a negative credit as uncertain and keeps the direction used by the totals', () => {
        const result = parseBankStatement(statement(['EUR;03.12.2001;05.12.2001;1;1;X;;-12,34;;;Refund'], '0,00', '-12,34')) as BankStatement;

        expect(result.totalsMatched).toBe(true);
        expect(result.transactions[0]).toMatchObject({ signedAmount: -1234, directionUncertain: true });
    });

    it('detects totals which do not match the rows', () => {
        const result = parseBankStatement(statement(['EUR;03.12.2001;05.12.2001;1;1;X;10,00;;;;A'], '20,00', '0,00')) as BankStatement;
        expect(result.totalsMatched).toBe(false);
    });

    it('reports the unreadable line instead of skipping it', () => {
        expect(parseBankStatement(statement(['EUR;31.02.2001;05.12.2001;1;1;X;10,00;;;;A'], '10,00', '0,00'))).toEqual({ invalidLine: 8 });
        expect(parseBankStatement(statement(['EUR;03.12.2001;05.12.2001;1;1;X;abc;;;;A'], '10,00', '0,00'))).toEqual({ invalidLine: 8 });
    });

    it('returns undefined for other files', () => {
        expect(parseBankStatement('a,b,c\n1,2,3')).toBeUndefined();
    });

    it('decodes both utf-8 and windows-1250', () => {
        expect(decodeBankStatement(new TextEncoder().encode('knjiženja').buffer as ArrayBuffer)).toBe('knjiženja');
        expect(decodeBankStatement(new Uint8Array([0x6b, 0x9e]).buffer as ArrayBuffer)).toBe('kž');
    });
});

describe('parseBankStatement with running balances', () => {
    const header = 'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance';
    const parse = (...rows: string[]) => parseBankStatement([header, ...rows, ''].join('\n')) as BankStatement;

    it('parses signed amounts, dates, products and quoted descriptions', () => {
        const result = parse(
            'Transfer,Savings,2001-05-03 02:00:00,2001-05-03 02:00:00,Pocket,20.00,0.00,EUR,COMPLETED,70.00',
            'Topup,Current,2001-05-01 10:00:00,2001-05-01 10:00:00,Top-up,1000.00,0.00,EUR,COMPLETED,1000.00',
            'Card Payment,Current,2001-05-01 23:10:00,2001-05-03 09:00:00,"Shop, Ltd",-12.5,0.00,EUR,COMPLETED,987.50'
        );

        expect(result.totalsMatched).toBe(true);
        expect(result.transactions.map(item => item.signedAmount)).toEqual([2000, 100000, -1250]);
        expect(result.transactions[2]).toMatchObject({ valueDate: '2001-05-01', valueTime: '23:10:00', bookingDate: '2001-05-03', description: 'Shop, Ltd', product: 'Current', directionUncertain: false });
    });

    it('includes the fee in the amount', () => {
        const result = parse(
            'Topup,Current,2001-05-01 10:00:00,2001-05-01 10:00:00,A,100.00,0.00,EUR,COMPLETED,100.00',
            'ATM,Current,2001-05-02 10:00:00,2001-05-02 10:00:00,B,-50.00,1.00,EUR,COMPLETED,49.00'
        );
        expect(result.totalsMatched).toBe(true);
        expect(result.transactions[1]!.signedAmount).toBe(-5100);
    });

    it('skips reverted transactions and keeps pending ones', () => {
        const result = parse(
            'Card Payment,Current,2001-05-01 10:00:00,,A,-1.00,0.00,EUR,REVERTED,',
            'Card Payment,Current,2001-05-02 10:00:00,,B,-2.00,0.00,EUR,PENDING,'
        );
        expect(result.transactions).toHaveLength(1);
        expect(result.transactions[0]).toMatchObject({ description: 'B', bookingDate: '2001-05-02' });
    });

    it('detects a missing row and an unreadable row', () => {
        const first = 'Topup,Current,2001-05-01 10:00:00,2001-05-01 10:00:00,A,100.00,0.00,EUR,COMPLETED,100.00';
        expect(parse(first, 'Card Payment,Current,2001-05-02 10:00:00,2001-05-02 10:00:00,B,-5.00,0.00,EUR,COMPLETED,85.00').totalsMatched).toBe(false);
        expect(parse(first, 'Card Payment,Current,2001-05-02 10:00:00,2001-05-02 10:00:00,B,x,0.00,EUR,COMPLETED,85.00')).toEqual({ invalidLine: 3 });
    });
});

describe('compareBankStatement', () => {
    it('matches any day between the value date and the booking date, and within the tolerance', () => {
        const result = compareBankStatement([bank('2001-12-05', '2001-12-08', -4321), bank('2001-12-10', '2001-12-10', -100)], [book('2001-12-07', -4321), book('2001-12-13', -100)], 3);
        expect(result.matched).toHaveLength(2);
        expect(result.missingInBook).toHaveLength(0);
    });

    it('does not match a different direction or a date outside of the tolerance', () => {
        const banks = [bank('2001-12-05', '2001-12-05', -4321), bank('2001-12-20', '2001-12-20', -100)];
        const books = [book('2001-12-05', 4321), book('2001-12-10', -100)];
        const result = compareBankStatement(banks, books, 3);
        expect(result.missingInBook).toEqual(banks);
        expect(result.missingInBank).toEqual(books);
    });

    it('uses every transaction only once when an amount repeats', () => {
        const banks = [bank('2001-12-01', '2001-12-03', -10000), bank('2001-12-07', '2001-12-08', -10000), bank('2001-12-14', '2001-12-16', -10000)];
        const result = compareBankStatement(banks, [book('2001-12-14', -10000), book('2001-12-01', -10000)], 3);
        expect(result.matched).toHaveLength(2);
        expect(result.missingInBook).toEqual([banks[1]]);
    });

    it('prefers more pairs over the closest pair', () => {
        const banks = [bank('2001-12-01', '2001-12-01', -100), bank('2001-12-04', '2001-12-04', -100)];
        const result = compareBankStatement(banks, [book('2001-12-04', -100), book('2001-12-07', -100)], 3);
        expect(result.matched).toHaveLength(2);
    });

    it('prefers the closest date when only one can be matched', () => {
        const banks = [bank('2001-12-01', '2001-12-01', -100), bank('2001-12-03', '2001-12-03', -100)];
        const result = compareBankStatement(banks, [book('2001-12-03', -100)], 3);
        expect(result.missingInBook).toEqual([banks[0]]);
    });

    it('uses the time to find the missing one of equal payments on the same day', () => {
        const morning = { ...bank('2001-05-04', '2001-05-05', -70), valueTime: '08:00:00' };
        const noon = { ...bank('2001-05-04', '2001-05-05', -70), valueTime: '11:30:00' };
        const evening = { ...bank('2001-05-04', '2001-05-05', -70), valueTime: '19:00:00' };

        expect(compareBankStatement([noon, morning], [{ ...book('2001-05-04', -70), time: '11:31:00' }], 3).missingInBook).toEqual([morning]);
        expect(compareBankStatement([noon, morning], [{ ...book('2001-05-04', -70), time: '08:05:00' }], 3).missingInBook).toEqual([noon]);
        expect(compareBankStatement([morning, noon, evening], [{ ...book('2001-05-04', -70), time: '19:02:00' }, { ...book('2001-05-04', -70), time: '08:00:00' }], 3).missingInBook).toEqual([noon]);
    });

    it('prefers the purchase date over other days until the booking date', () => {
        const banks = [bank('2001-05-01', '2001-05-03', -70), bank('2001-05-03', '2001-05-05', -70)];
        expect(compareBankStatement(banks, [book('2001-05-03', -70)], 3).missingInBook).toEqual([banks[0]]);
        expect(compareBankStatement([...banks].reverse(), [book('2001-05-01', -70)], 3).missingInBook).toEqual([banks[1]]);
    });

    it('matches an uncertain direction in both directions', () => {
        const result = compareBankStatement([bank('2001-12-03', '2001-12-05', -1234, true)], [book('2001-12-04', 1234)], 0);
        expect(result.matched).toHaveLength(1);
    });

    it('ignores extra transactions outside of the statement period', () => {
        const result = compareBankStatement([bank('2001-12-03', '2001-12-05', -1), bank('2001-12-20', '2001-12-20', -2)], [book('2001-12-02', -9), book('2001-12-10', -9), book('2001-12-21', -9)], 3);
        expect(result.missingInBank.map(item => item.date)).toEqual(['2001-12-10']);
    });
});

describe('findSimilarBookTransaction', () => {
    it('finds the closest transaction with the same absolute amount', () => {
        const candidates = [book('2001-11-01', -100, 'far'), book('2001-12-10', 100, 'near'), book('2001-12-05', -200, 'other')];
        expect(findSimilarBookTransaction(bank('2001-12-05', '2001-12-05', -100), candidates)?.source).toBe('near');
        expect(findSimilarBookTransaction(bank('2001-12-05', '2001-12-05', -300), candidates)).toBeUndefined();
    });
});
