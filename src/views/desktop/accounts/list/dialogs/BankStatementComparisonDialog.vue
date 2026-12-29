<template>
    <v-dialog :persistent="loading" v-model="showState">
        <one-column-dialog-layout content-class="pa-0" footer-class="py-2" :disabled="loading" :loading="loading"
                                  :title="tt('Compare with Bank Statement')" :cancel-button-title="tt('Close')"
                                  @cancel="showState = false">
            <template #toolbar>
                <v-select class="me-2" density="compact" width="200" :label="tt('Bank Sub-account')" :disabled="loading"
                          :items="products" v-model="selectedProduct" @update:model-value="loadBookTransactions"
                          v-if="products.length > 1" />
                <v-select class="me-2" density="compact" width="200" item-title="name" item-value="value"
                          :label="tt('Allowed Date Difference (Days)')" :disabled="loading" :items="toleranceOptions"
                          v-model="toleranceDays" />
                <v-btn density="comfortable" color="primary" variant="outlined" :disabled="loading"
                       :prepend-icon="mdiFileUploadOutline" @click="fileInput?.click()">
                    {{ tt('Select Bank Statement File') }}
                </v-btn>
            </template>

            <template #subtitle>
                <div class="text-body-large text-wrap mx-5 mt-1">
                    <span>{{ account?.name }}</span>
                    <span class="ms-2" v-if="statement">{{ fileName }}</span>
                    <template v-if="comparison">
                        <span class="ms-4">{{ tt('Net Cash Flow') }} ({{ tt('Bank Statement') }})</span>
                        <span class="text-primary ms-2">{{ formatAmount(bankNetAmount) }}</span>
                    </template>
                </div>
                <v-alert class="mx-5 mt-2" density="compact" type="warning" variant="tonal" v-if="statement?.totalsMatched === false">
                    {{ tt('The totals in the bank statement do not match its transactions, the file may be incomplete.') }}
                </v-alert>
                <v-alert class="mx-5 mt-2" density="compact" type="warning" variant="tonal" v-if="skippedCurrencyCount">
                    {{ tt('Transactions in other currencies were skipped') }}: {{ formatNumberToLocalizedNumerals(skippedCurrencyCount) }}
                </v-alert>
                <v-tabs class="mx-3 mt-1" density="compact" v-model="activeTab" v-if="comparison">
                    <v-tab value="missingInBook">{{ tt('Missing in ezBookkeeping') }} ({{ formatNumberToLocalizedNumerals(comparison.missingInBook.length) }})</v-tab>
                    <v-tab value="missingInBank">{{ tt('Not in Bank Statement') }} ({{ formatNumberToLocalizedNumerals(comparison.missingInBank.length) }})</v-tab>
                    <v-tab value="matched">{{ tt('Matched') }} ({{ formatNumberToLocalizedNumerals(comparison.matched.length) }})</v-tab>
                </v-tabs>
            </template>

            <template #content>
                <div class="text-center text-body-large text-wrap pa-10" v-if="!comparison">
                    {{ loading ? tt('Loading...') : tt('Select the CSV file with transactions exported from your bank. The file is only read in your browser.') }}
                </div>
                <v-data-table class="bank-statement-comparison-table" fixed-header height="60vh" density="compact" item-value="key" :hover="true"
                              :headers="headers" :items="rows" :items-per-page="-1" :hide-default-footer="true"
                              :no-data-text="tt('No transaction data')" v-else>
                    <template #item.date="{ item }">
                        <span>{{ formatDate(item.date) }}</span>
                        <div class="text-body-small text-medium-emphasis" v-if="item.bookingDate && item.bookingDate !== item.date">
                            {{ tt('Booked') }}: {{ formatDate(item.bookingDate) }}
                        </div>
                    </template>
                    <template #item.signedAmount="{ item }">
                        <span :class="item.signedAmount < 0 ? 'text-expense' : 'text-income'">{{ formatAmount(item.signedAmount) }}</span>
                    </template>
                    <template #item.description="{ item }">
                        <div>{{ item.description }}</div>
                        <div class="text-body-small text-medium-emphasis" v-if="item.counterparty && item.counterparty !== item.description">{{ item.counterparty }}</div>
                        <div class="text-body-small text-warning" v-if="item.directionUncertain">
                            {{ tt('The bank exported this as a negative credit, it may be a refund. Check whether it is income or expense.') }}
                        </div>
                        <div class="text-body-small text-warning" v-if="item.similar">
                            {{ tt('Possibly entered with another date or type') }}:
                            <a class="cursor-pointer" @click="showTransaction(item.similar.source)">{{ formatDate(item.similar.date) }}, {{ formatAmount(item.similar.signedAmount) }} {{ item.similar.source.comment }}</a>
                        </div>
                    </template>
                    <template #item.operation="{ item }">
                        <v-btn density="compact" variant="text" color="primary" :disabled="loading" @click="addTransaction(item.bankTransaction)" v-if="activeTab === 'missingInBook' && item.bankTransaction">
                            {{ tt('Add') }}
                        </v-btn>
                        <v-btn density="compact" variant="text" color="default" :disabled="loading" @click="showTransaction(item.bookTransaction)" v-else-if="item.bookTransaction && item.bookTransaction.type !== TransactionType.ModifyBalance">
                            {{ tt('View') }}
                        </v-btn>
                    </template>
                </v-data-table>
            </template>

            <template #footer v-if="comparison">
                <span class="w-100 text-body-large">{{ tt('Total Amount') }} <span class="text-primary ms-2">{{ formatAmount(rowsTotalAmount) }}</span></span>
            </template>
        </one-column-dialog-layout>
    </v-dialog>

    <input ref="fileInput" type="file" style="display: none" accept=".csv" @change="onFileSelected($event)" />
    <edit-dialog ref="editDialog" :type="TransactionEditPageType.Transaction" />
</template>

<script setup lang="ts">
import OneColumnDialogLayout from '@/components/desktop/OneColumnDialogLayout.vue';
import EditDialog from '@/views/desktop/transactions/list/dialogs/EditDialog.vue';
import { TransactionEditPageType } from '@/views/base/transactions/TransactionEditPageBase.ts';

import { ref, computed, useTemplateRef } from 'vue';

import { useI18n } from '@/locales/helpers.ts';

import { useAccountsStore } from '@/stores/account.ts';
import { useTransactionCategoriesStore } from '@/stores/transactionCategory.ts';
import { useTransactionsStore } from '@/stores/transaction.ts';
import { useDesktopPageStore } from '@/stores/desktopPage.ts';

import type { NameNumeralValue } from '@/core/base.ts';
import type { DateTime, TextualYearMonthDay } from '@/core/datetime.ts';
import { TransactionType } from '@/core/transaction.ts';

import type { Account } from '@/models/account.ts';
import { Transaction, type TransactionReconciliationStatementResponseItem } from '@/models/transaction.ts';

import {
    type BankStatement,
    type BankStatementComparison,
    type BankStatementTransaction,
    type BookTransaction,
    compareBankStatement,
    decodeBankStatement,
    findSimilarBookTransaction,
    getSignedAmountInAccount,
    parseBankStatement
} from '@/lib/bank_statement.ts';
import { getYearMonthDayDateTime, parseDateTimeFromUnixTimeWithTimezoneOffset } from '@/lib/datetime.ts';
import { parseBigDecimal } from '@/lib/numeral.ts';

import {
    mdiFileUploadOutline
} from '@mdi/js';

type EditDialogType = InstanceType<typeof EditDialog>;
type BookItem = TransactionReconciliationStatementResponseItem;

interface ComparisonRow {
    readonly key: string;
    readonly date: TextualYearMonthDay;
    readonly bookingDate?: TextualYearMonthDay;
    readonly signedAmount: number;
    readonly description: string;
    readonly counterparty?: string;
    readonly directionUncertain?: boolean;
    readonly similar?: BookTransaction<BookItem>;
    readonly bankTransaction?: BankStatementTransaction;
    readonly bookTransaction?: BookItem;
}

// transactions are also loaded some days around the statement period to find those entered with a wrong date
const EXTRA_DAYS_TO_LOAD: number = 31;
const DEFAULT_TOLERANCE_DAYS: number = 3;

const { tt, formatDateTimeToShortDate, formatNumberToLocalizedNumerals, formatAmountToLocalizedNumeralsWithCurrency } = useI18n();

const accountsStore = useAccountsStore();
const transactionCategoriesStore = useTransactionCategoriesStore();
const transactionsStore = useTransactionsStore();
const desktopPageStore = useDesktopPageStore();

const fileInput = useTemplateRef<HTMLInputElement>('fileInput');
const editDialog = useTemplateRef<EditDialogType>('editDialog');

const showState = ref<boolean>(false);
const loading = ref<boolean>(false);
const account = ref<Account | undefined>(undefined);
const fileName = ref<string>('');
const statement = ref<BankStatement | undefined>(undefined);
const bookTransactions = ref<BookTransaction<BookItem>[] | undefined>(undefined);
const toleranceDays = ref<number>(DEFAULT_TOLERANCE_DAYS);
const selectedProduct = ref<string>('');
const activeTab = ref<string>('missingInBook');

const toleranceOptions = computed<NameNumeralValue[]>(() => [0, 1, 2, 3, 5, 7, 14].map(value => ({ value: value, name: formatNumberToLocalizedNumerals(value) })));
const products = computed<string[]>(() => getProductsOrderByCount(statement.value));
const productTransactions = computed<BankStatementTransaction[]>(() => (statement.value?.transactions ?? []).filter(item => (item.product ?? '') === selectedProduct.value));
const statementTransactions = computed<BankStatementTransaction[]>(() => productTransactions.value.filter(item => item.currency === account.value?.currency));
const skippedCurrencyCount = computed<number>(() => productTransactions.value.length - statementTransactions.value.length);
const bankNetAmount = computed<number>(() => statementTransactions.value.reduce((total, item) => total + item.signedAmount, 0));
const comparison = computed<BankStatementComparison<BookItem> | undefined>(() => bookTransactions.value ? compareBankStatement(statementTransactions.value, bookTransactions.value, toleranceDays.value) : undefined);

const headers = computed<object[]>(() => [
    { key: 'date', value: 'date', title: tt('Date'), nowrap: true },
    { key: 'signedAmount', value: 'signedAmount', title: tt('Amount'), nowrap: true, align: 'end' },
    { key: 'description', value: 'description', title: tt('Description'), width: '100%' },
    { key: 'operation', title: tt('Operation'), sortable: false, nowrap: true, align: 'center' }
]);

const rows = computed<ComparisonRow[]>(() => {
    if (!comparison.value) {
        return [];
    }

    let result: ComparisonRow[];

    if (activeTab.value === 'missingInBank') {
        result = comparison.value.missingInBank.map(item => ({
            key: item.source.id,
            date: item.date,
            signedAmount: item.signedAmount,
            description: item.source.type === TransactionType.ModifyBalance ? tt('Modify Balance') : getBookDescription(item.source),
            bookTransaction: item.source
        }));
    } else if (activeTab.value === 'matched') {
        result = comparison.value.matched.map(item => ({
            ...getBankRow(item.bankTransaction),
            counterparty: `${formatDate(item.bookTransaction.date)}: ${getBookDescription(item.bookTransaction.source)}`,
            bookTransaction: item.bookTransaction.source
        }));
    } else {
        const matchedTransactions = new Set(comparison.value.matched.map(item => item.bookTransaction));
        const unmatchedTransactions = (bookTransactions.value ?? []).filter(item => !matchedTransactions.has(item) && item.source.type !== TransactionType.ModifyBalance);

        result = comparison.value.missingInBook.map(item => ({
            ...getBankRow(item),
            similar: findSimilarBookTransaction(item, unmatchedTransactions)
        }));
    }

    return result.sort((a, b) => b.date.localeCompare(a.date));
});

const rowsTotalAmount = computed<number>(() => rows.value.reduce((total, item) => total + item.signedAmount, 0));

function getProductsOrderByCount(statement: BankStatement | undefined): string[] {
    const counts: Record<string, number> = {};

    for (const item of statement?.transactions ?? []) {
        counts[item.product ?? ''] = (counts[item.product ?? ''] ?? 0) + 1;
    }

    return Object.keys(counts).sort((a, b) => counts[b]! - counts[a]!);
}

function getBankRow(item: BankStatementTransaction): ComparisonRow {
    return {
        key: `bank-${item.index}`,
        date: item.valueDate,
        bookingDate: item.bookingDate,
        signedAmount: item.signedAmount,
        description: item.description || item.counterparty,
        counterparty: item.counterparty,
        directionUncertain: item.directionUncertain,
        bankTransaction: item
    };
}

function getBookDescription(item: BookItem): string {
    const categoryName = transactionCategoriesStore.allTransactionCategoriesMap[item.categoryId]?.name ?? '';
    return [categoryName, item.comment].filter(text => !!text).join(' · ');
}

function toDateTime(date: TextualYearMonthDay): DateTime {
    const [year, month, day] = date.split('-').map(Number) as [number, number, number];
    return getYearMonthDayDateTime(year, month, day);
}

function formatDate(date: TextualYearMonthDay): string {
    return formatDateTimeToShortDate(toDateTime(date));
}

function formatAmount(amount: number): string {
    return formatAmountToLocalizedNumeralsWithCurrency(parseBigDecimal(amount), account.value?.currency);
}

function open(options: { account: Account }): void {
    account.value = options.account;
    fileName.value = '';
    statement.value = undefined;
    bookTransactions.value = undefined;
    toleranceDays.value = DEFAULT_TOLERANCE_DAYS;
    activeTab.value = 'missingInBook';
    loading.value = false;
    showState.value = true;
}

function onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';

    if (!file) {
        return;
    }

    file.arrayBuffer().then(data => {
        const result = parseBankStatement(decodeBankStatement(data));

        if (!result || ('transactions' in result && !result.transactions.length)) {
            desktopPageStore.addErrorToast('This file is not a supported bank statement');
            return;
        }

        if ('invalidLine' in result) {
            desktopPageStore.addErrorToast(`${tt('Unable to read a line in the bank statement')}: ${result.invalidLine}`);
            return;
        }

        fileName.value = file.name;
        statement.value = result;
        selectedProduct.value = getProductsOrderByCount(result)[0] ?? '';
        bookTransactions.value = undefined;
        activeTab.value = 'missingInBook';

        if (!statementTransactions.value.length) {
            desktopPageStore.addErrorToast('The bank statement has no transactions in the currency of this account');
            return;
        }

        loadBookTransactions();
    }).catch(() => {
        desktopPageStore.addErrorToast('This file is not a supported bank statement');
    });
}

function loadBookTransactions(): void {
    const accountId = account.value?.id;

    if (!accountId || !statementTransactions.value.length) {
        bookTransactions.value = undefined;
        return;
    }

    const dates = statementTransactions.value.flatMap(item => [item.valueDate, item.bookingDate]).sort();
    loading.value = true;

    Promise.all([
        accountsStore.loadAllAccounts({ force: false }),
        transactionCategoriesStore.loadAllCategories({ force: false })
    ]).then(() => transactionsStore.getReconciliationStatements({
        accountId: accountId,
        startTime: toDateTime(dates[0]!).subtract(EXTRA_DAYS_TO_LOAD, 'days').getUnixTime(),
        endTime: toDateTime(dates[dates.length - 1]!).add(EXTRA_DAYS_TO_LOAD, 'days').getUnixTime()
    })).then(result => {
        bookTransactions.value = result.transactions.map(item => ({
            date: parseDateTimeFromUnixTimeWithTimezoneOffset(item.time, item.utcOffset).getGregorianCalendarYearDashMonthDashDay(),
            signedAmount: getSignedAmountInAccount(item, accountId),
            source: item
        }));
        loading.value = false;
    }).catch(error => {
        loading.value = false;

        if (!error.processed) {
            desktopPageStore.addErrorToast(error);
        }
    });
}

function addTransaction(item: BankStatementTransaction): void {
    openEditDialog({
        time: toDateTime(item.valueDate).set({ hour: 12 }).getUnixTime(),
        type: item.signedAmount < 0 ? TransactionType.Expense : TransactionType.Income,
        amount: Math.abs(item.signedAmount),
        accountId: account.value?.id,
        comment: item.description || item.counterparty,
        noTransactionDraft: true
    });
}

function showTransaction(item: BookItem): void {
    openEditDialog({
        id: item.id,
        currentTransaction: Transaction.of(item)
    });
}

function openEditDialog(options: Parameters<EditDialogType['open']>[0]): void {
    editDialog.value?.open(options).then(result => {
        if (result && result.message) {
            desktopPageStore.addToast(result.message);
        }

        loadBookTransactions();
    }).catch(error => {
        if (error) {
            desktopPageStore.addErrorToast(error);
        }
    });
}

defineExpose({
    open
});
</script>
