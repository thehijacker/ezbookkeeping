import type { TextualYearMonthDay } from '@/core/datetime.ts';
import { TransactionType } from '@/core/transaction.ts';

import type { TransactionInfoResponse, TransactionReconciliationStatementResponseItem } from '@/models/transaction.ts';

const SECONDS_PER_DAY: number = 24 * 60 * 60;
const MILLISECONDS_PER_DAY: number = SECONDS_PER_DAY * 1000;
// one day outside of the statement dates always counts more than any difference within them
const DAY_OUTSIDE_COST: number = 100 * SECONDS_PER_DAY;

const VALUE_DATE_COLUMN: string = 'datum valute';
const BOOKING_DATE_COLUMN_PREFIX: string = 'datum knji';
const DEBIT_COLUMN: string = 'breme';
const CREDIT_COLUMN: string = 'dobro';
const CURRENCY_COLUMN: string = 'valuta';
const TRANSACTION_ID_COLUMN: string = 'id transakcije';
const COUNTERPARTY_COLUMN_PREFIX: string = 'prejemnik';
const DESCRIPTION_COLUMN_PREFIX: string = 'opis';

const RUNNING_BALANCE_STATEMENT_COLUMNS = ['product', 'started date', 'completed date', 'description', 'amount', 'fee', 'currency', 'state', 'balance'] as const;
const RUNNING_BALANCE_STATEMENT_COMPLETED_STATE: string = 'completed';
const RUNNING_BALANCE_STATEMENT_PENDING_STATE: string = 'pending';

// signed amounts are in 1/100 of the currency unit, positive means money coming in to the account
export interface BankStatementTransaction {
    readonly index: number;
    readonly currency: string;
    readonly valueDate: TextualYearMonthDay;
    readonly bookingDate: TextualYearMonthDay;
    // the local time (HH:mm:ss) on the value date, only available if the file contains it
    readonly valueTime?: string;
    readonly bankTransactionId: string;
    readonly counterparty: string;
    readonly description: string;
    readonly signedAmount: number;
    // the bank exports some card refunds as a negative credit, so the real direction cannot be determined from the file
    readonly directionUncertain: boolean;
    // the pocket or sub-account in the bank, only available if the file contains transactions of several of them
    readonly product?: string;
}

export interface BankStatement {
    readonly transactions: BankStatementTransaction[];
    // false if the rows do not add up to the totals or balances in the file, undefined if the file has neither of them
    readonly totalsMatched: boolean | undefined;
}

export interface BookTransaction<T> {
    readonly date: TextualYearMonthDay;
    // the local time (HH:mm:ss)
    readonly time?: string;
    readonly signedAmount: number;
    readonly source: T;
}

export interface BankStatementMatch<T> {
    readonly bankTransaction: BankStatementTransaction;
    readonly bookTransaction: BookTransaction<T>;
}

export interface BankStatementComparison<T> {
    readonly matched: BankStatementMatch<T>[];
    readonly missingInBook: BankStatementTransaction[];
    readonly missingInBank: BookTransaction<T>[];
}

export function decodeBankStatement(data: ArrayBuffer): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
        return new TextDecoder('windows-1250').decode(data);
    }
}

function splitRow(line: string, separator: string): string[] {
    const columns: string[] = [];
    let column = '';
    let quoted = false;

    for (let i = 0; i < line.length; i++) {
        const char = line.charAt(i);

        if (quoted) {
            if (char !== '"') {
                column += char;
            } else if (line.charAt(i + 1) === '"') {
                column += char;
                i++;
            } else {
                quoted = false;
            }
        } else if (char === '"' && column === '') {
            quoted = true;
        } else if (char === separator) {
            columns.push(column.trim());
            column = '';
        } else {
            column += char;
        }
    }

    columns.push(column.trim());
    return columns;
}

function parseStatementAmount(value: string): number | undefined {
    if (!/^-?(\d+|\d{1,3}(\.\d{3})+)(,\d{1,2})?$/.test(value)) {
        return undefined;
    }

    const negative = value.startsWith('-');
    const [integer, decimals] = value.replace(/[-.]/g, '').split(',');
    const amount = Number(integer) * 100 + Number((decimals ?? '').padEnd(2, '0'));

    return negative ? -amount : amount;
}

function parseStatementDate(value: string): TextualYearMonthDay | undefined {
    const parts = /^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})$/.exec(value);

    if (!parts) {
        return undefined;
    }

    const textualDate = `${parts[3]}-${parts[2]!.padStart(2, '0')}-${parts[1]!.padStart(2, '0')}`;
    const date = new Date(`${textualDate}T00:00:00Z`);

    if (Number.isNaN(date.getTime()) || date.toISOString().substring(0, 10) !== textualDate) {
        return undefined;
    }

    return textualDate as TextualYearMonthDay;
}

// returns undefined if the content is not a supported statement, or the line number if a row is unreadable
export function parseBankStatement(content: string): BankStatement | { readonly invalidLine: number } | undefined {
    const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
    return parseDebitCreditStatement(lines) ?? parseRunningBalanceStatement(lines);
}

function parseDecimalPointAmount(value: string): number | undefined {
    if (!/^-?\d+(\.\d{1,2})?$/.test(value)) {
        return undefined;
    }

    return parseStatementAmount(value.replace('.', ','));
}

function parseIsoDate(value: string): TextualYearMonthDay | undefined {
    const parts = /^(\d{4})-(\d{2})-(\d{2})( \d{2}:\d{2}(:\d{2})?)?$/.exec(value);
    return parts ? parseStatementDate(`${parts[3]}.${parts[2]}.${parts[1]}`) : undefined;
}

// comma separated file having one signed amount column and the balance after each transaction
function parseRunningBalanceStatement(lines: string[]): BankStatement | { readonly invalidLine: number } | undefined {
    const rows = lines.map(line => splitRow(line, ','));
    const header = (rows[0] ?? []).map(column => column.toLowerCase());

    if (!RUNNING_BALANCE_STATEMENT_COLUMNS.every(column => header.includes(column))) {
        return undefined;
    }

    const transactions: BankStatementTransaction[] = [];
    // the expected balance after the previous transaction of every product and currency
    const balances: Record<string, number> = {};
    let balancesMatched = true;

    for (let i = 1; i < rows.length; i++) {
        const row = rows[i]!;

        if (row.every(column => !column)) {
            continue;
        }

        const getValue = (column: typeof RUNNING_BALANCE_STATEMENT_COLUMNS[number]): string => row[header.indexOf(column)] ?? '';
        const state = getValue('state').toLowerCase();

        // reverted and declined transactions did not move any money
        if (state && state !== RUNNING_BALANCE_STATEMENT_COMPLETED_STATE && state !== RUNNING_BALANCE_STATEMENT_PENDING_STATE) {
            continue;
        }

        const startedDate = parseIsoDate(getValue('started date'));
        const completedDate = getValue('completed date') ? parseIsoDate(getValue('completed date')) : startedDate;
        const amount = parseDecimalPointAmount(getValue('amount'));
        const fee = parseDecimalPointAmount(getValue('fee') || '0');
        const balance = getValue('balance') ? parseDecimalPointAmount(getValue('balance')) : null;
        const currency = getValue('currency');
        const product = getValue('product');

        if (!state || !currency || !startedDate || !completedDate || amount === undefined || fee === undefined || balance === undefined) {
            return { invalidLine: i + 1 };
        }

        const signedAmount = amount - fee;

        if (balance !== null) {
            const balanceKey = `${product}|${currency}`;
            const previousBalance = balances[balanceKey];

            if (previousBalance !== undefined && previousBalance + signedAmount !== balance) {
                balancesMatched = false;
            }

            balances[balanceKey] = balance;
        }

        transactions.push({
            index: transactions.length,
            currency: currency,
            valueDate: startedDate,
            bookingDate: completedDate,
            valueTime: /\d{2}:\d{2}(:\d{2})?$/.exec(getValue('started date'))?.[0],
            bankTransactionId: '',
            counterparty: '',
            description: getValue('description'),
            signedAmount: signedAmount,
            directionUncertain: false,
            product: product
        });
    }

    return {
        transactions: transactions,
        totalsMatched: balancesMatched
    };
}

// semicolon separated file having separate debit and credit columns
function parseDebitCreditStatement(lines: string[]): BankStatement | { readonly invalidLine: number } | undefined {
    const rows = lines.map(line => splitRow(line, ';'));
    const lowerCaseRows = rows.map(row => row.map(column => column.toLowerCase()));
    const headerIndex = lowerCaseRows.findIndex(row => row.includes(VALUE_DATE_COLUMN) && row.includes(DEBIT_COLUMN) && row.includes(CREDIT_COLUMN));
    const header = lowerCaseRows[headerIndex];

    if (!header) {
        return undefined;
    }

    const currencyColumn = header.indexOf(CURRENCY_COLUMN);
    const valueDateColumn = header.indexOf(VALUE_DATE_COLUMN);
    const bookingDateColumn = header.findIndex(column => column.startsWith(BOOKING_DATE_COLUMN_PREFIX));
    const transactionIdColumn = header.indexOf(TRANSACTION_ID_COLUMN);
    const counterpartyColumn = header.findIndex(column => column.startsWith(COUNTERPARTY_COLUMN_PREFIX));
    const debitColumn = header.indexOf(DEBIT_COLUMN);
    const creditColumn = header.indexOf(CREDIT_COLUMN);
    const descriptionColumn = header.findIndex(column => column.startsWith(DESCRIPTION_COLUMN_PREFIX));

    if (currencyColumn < 0 || bookingDateColumn < 0) {
        return undefined;
    }

    const transactions: BankStatementTransaction[] = [];
    const totals: Record<string, { debit: number, credit: number }> = {};

    for (let i = headerIndex + 1; i < rows.length; i++) {
        const row = rows[i]!;

        if (row.every(column => !column)) {
            continue;
        }

        const debitText = row[debitColumn] ?? '';
        const creditText = row[creditColumn] ?? '';
        const debit = debitText ? parseStatementAmount(debitText) : 0;
        const credit = creditText ? parseStatementAmount(creditText) : 0;
        const valueDate = parseStatementDate(row[valueDateColumn] ?? '');
        const bookingDate = parseStatementDate(row[bookingDateColumn] ?? '');
        const currency = row[currencyColumn];

        if (!currency || !valueDate || !bookingDate || debit === undefined || credit === undefined || (!debitText && !creditText)) {
            return { invalidLine: i + 1 };
        }

        const total = totals[currency] ?? { debit: 0, credit: 0 };
        total.debit += debit;
        total.credit += credit;
        totals[currency] = total;

        transactions.push({
            index: transactions.length,
            currency: currency,
            valueDate: valueDate,
            bookingDate: bookingDate,
            bankTransactionId: row[transactionIdColumn] ?? '',
            counterparty: row[counterpartyColumn] ?? '',
            description: row[descriptionColumn] ?? '',
            signedAmount: credit - debit,
            directionUncertain: debit < 0 || credit < 0
        });
    }

    return {
        transactions: transactions,
        totalsMatched: isTotalsMatched(rows.slice(0, headerIndex), lowerCaseRows, totals)
    };
}

function isTotalsMatched(rowsBeforeHeader: string[][], lowerCaseRows: string[][], totals: Record<string, { debit: number, credit: number }>): boolean | undefined {
    const summaryIndex = lowerCaseRows.slice(0, rowsBeforeHeader.length).findIndex(row => row[0] === CURRENCY_COLUMN && row[1] === DEBIT_COLUMN && row[2] === CREDIT_COLUMN);

    if (summaryIndex < 0) {
        return undefined;
    }

    for (const row of rowsBeforeHeader.slice(summaryIndex + 1)) {
        if (!row[0]) {
            break;
        }

        const total = totals[row[0]] ?? { debit: 0, credit: 0 };

        if (parseStatementAmount(row[1] || '0') !== total.debit || parseStatementAmount(row[2] || '0') !== total.credit) {
            return false;
        }
    }

    return true;
}

export function getSignedAmountInAccount(transaction: TransactionInfoResponse & Partial<TransactionReconciliationStatementResponseItem>, accountId: string): number {
    if (transaction.type === TransactionType.Income) {
        return transaction.sourceAmount;
    } else if (transaction.type === TransactionType.Expense) {
        return -transaction.sourceAmount;
    } else if (transaction.type === TransactionType.Transfer) {
        return transaction.destinationAccountId === accountId ? transaction.destinationAmount : -transaction.sourceAmount;
    } else {
        return Number(transaction.accountClosingBalance ?? 0) - Number(transaction.accountOpeningBalance ?? 0);
    }
}

function toDayNumber(date: TextualYearMonthDay): number {
    return Math.round(Date.parse(`${date}T00:00:00Z`) / MILLISECONDS_PER_DAY);
}

// card payments have the purchase date as the value date and are booked some days later, any day between them is an exact match
function getDaysBetween(bankTransaction: BankStatementTransaction, bookDate: TextualYearMonthDay): number {
    const day = toDayNumber(bookDate);
    const valueDay = toDayNumber(bankTransaction.valueDate);
    const bookingDay = toDayNumber(bankTransaction.bookingDate);

    return Math.max(Math.min(valueDay, bookingDay) - day, day - Math.max(valueDay, bookingDay), 0);
}

function toSecondOfDay(time: string | undefined): number {
    const [hour, minute, second] = (time ?? '').split(':').map(Number);
    return (hour || 0) * 3600 + (minute || 0) * 60 + (second || 0);
}

// the difference to the purchase itself, the time only counts if the statement contains it
function getSecondsToValueDate<T>(bankTransaction: BankStatementTransaction, bookTransaction: BookTransaction<T>): number {
    const days = toDayNumber(bookTransaction.date) - toDayNumber(bankTransaction.valueDate);
    const seconds = bankTransaction.valueTime && bookTransaction.time ? toSecondOfDay(bookTransaction.time) - toSecondOfDay(bankTransaction.valueTime) : 0;
    return Math.abs(days * SECONDS_PER_DAY + seconds);
}

// pairs two lists having the same amount, first maximizes the count of pairs and then minimizes the date and time differences
function pairByDate<T>(bankTransactions: BankStatementTransaction[], bookTransactions: BookTransaction<T>[], toleranceDays: number): BankStatementMatch<T>[] {
    const banks = [...bankTransactions].sort((a, b) => toDayNumber(a.valueDate) - toDayNumber(b.valueDate) || toSecondOfDay(a.valueTime) - toSecondOfDay(b.valueTime) || toDayNumber(a.bookingDate) - toDayNumber(b.bookingDate));
    const books = [...bookTransactions].sort((a, b) => toDayNumber(a.date) - toDayNumber(b.date) || toSecondOfDay(a.time) - toSecondOfDay(b.time));
    // every pair is worth more than all differences together, so the count of pairs always takes precedence
    const pairScore = (toleranceDays + 1) * DAY_OUTSIDE_COST * (Math.min(banks.length, books.length) + 1);
    const scores: number[][] = Array.from({ length: banks.length + 1 }, () => new Array<number>(books.length + 1).fill(0));

    const getPairScore = (i: number, j: number): number => {
        const days = getDaysBetween(banks[i]!, books[j]!.date);
        return days <= toleranceDays ? pairScore - days * DAY_OUTSIDE_COST - Math.min(getSecondsToValueDate(banks[i]!, books[j]!), DAY_OUTSIDE_COST - 1) : -1;
    };

    for (let i = banks.length - 1; i >= 0; i--) {
        for (let j = books.length - 1; j >= 0; j--) {
            const score = getPairScore(i, j);
            scores[i]![j] = Math.max(scores[i + 1]![j]!, scores[i]![j + 1]!, score > 0 ? score + scores[i + 1]![j + 1]! : 0);
        }
    }

    const pairs: BankStatementMatch<T>[] = [];
    let i = 0, j = 0;

    while (i < banks.length && j < books.length) {
        const score = getPairScore(i, j);

        if (score > 0 && scores[i]![j] === score + scores[i + 1]![j + 1]!) {
            pairs.push({ bankTransaction: banks[i]!, bookTransaction: books[j]! });
            i++;
            j++;
        } else if (scores[i]![j] === scores[i + 1]![j]!) {
            i++;
        } else {
            j++;
        }
    }

    return pairs;
}

export function compareBankStatement<T>(bankTransactions: BankStatementTransaction[], bookTransactions: BookTransaction<T>[], toleranceDays: number): BankStatementComparison<T> {
    const matched: BankStatementMatch<T>[] = [];
    const remainingBank = new Set(bankTransactions);
    const remainingBook = new Set(bookTransactions);

    const matchByAmount = (banks: BankStatementTransaction[], getAmount: (signedAmount: number) => number): void => {
        for (const amount of new Set(banks.map(item => getAmount(item.signedAmount)))) {
            const pairs = pairByDate(
                banks.filter(item => getAmount(item.signedAmount) === amount),
                [...remainingBook].filter(item => getAmount(item.signedAmount) === amount),
                toleranceDays
            );

            for (const pair of pairs) {
                matched.push(pair);
                remainingBank.delete(pair.bankTransaction);
                remainingBook.delete(pair.bookTransaction);
            }
        }
    };

    matchByAmount(bankTransactions.filter(item => !item.directionUncertain), amount => amount);
    matchByAmount(bankTransactions.filter(item => item.directionUncertain), Math.abs);

    // the statement only covers its own booking period, transactions outside of it are not expected to be in the file
    const bookingDates = bankTransactions.map(item => item.bookingDate).sort();
    const firstDate = bookingDates[0];
    const lastDate = bookingDates[bookingDates.length - 1];

    return {
        matched: matched,
        missingInBook: bankTransactions.filter(item => remainingBank.has(item)),
        missingInBank: firstDate && lastDate ? bookTransactions.filter(item => remainingBook.has(item) && item.date >= firstDate && item.date <= lastDate) : []
    };
}

// finds an unmatched transaction with the same absolute amount, which is probably the same one entered with a wrong date or direction
export function findSimilarBookTransaction<T>(bankTransaction: BankStatementTransaction, candidates: BookTransaction<T>[]): BookTransaction<T> | undefined {
    return candidates
        .filter(item => Math.abs(item.signedAmount) === Math.abs(bankTransaction.signedAmount))
        .sort((a, b) => getDaysBetween(bankTransaction, a.date) - getDaysBetween(bankTransaction, b.date))[0];
}
