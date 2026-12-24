import type { User } from "@supabase/supabase-js";
import {
  normalizeLedger,
  type LedgerData,
  type LedgerTransaction,
} from "@/lib/ledger";
import { supabase } from "@/lib/supabase";

export type CustomerDirectoryEntry = {
  id: string;
  name: string;
  phone: string;
  lastUsed: string;
  is_favorite: boolean;
};

type LedgerSnapshot = {
  ledger: LedgerData;
  customers: CustomerDirectoryEntry[];
};

type StoredCustomer = {
  id: string;
  data: unknown;
  is_favorite?: boolean | null;
};

const SUPABASE_PAGE_SIZE = 1000;

type SupabaseQueryError = {
  message: string;
  code?: string;
};

type SupabasePage<T> = {
  data: T[] | null;
  error: SupabaseQueryError | null;
};

async function fetchAllRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<SupabasePage<T>>,
): Promise<SupabasePage<T>> {
  const rows: T[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await fetchPage(from, from + SUPABASE_PAGE_SIZE - 1);
    if (error) return { data: null, error };

    const page = data ?? [];
    rows.push(...page);
    if (page.length < SUPABASE_PAGE_SIZE) {
      return { data: rows, error: null };
    }
    from += SUPABASE_PAGE_SIZE;
  }
}

export type CustomerAnalyticsTransaction = Pick<
  LedgerTransaction,
  | "customer"
  | "phone"
  | "kind"
  | "amount"
  | "commission"
  | "walletCommission"
  | "date"
>;

function throwOnError(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}

function validTimestamp(...values: unknown[]): string | undefined {
  return values.find(
    (value): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      Number.isFinite(new Date(value).getTime()),
  );
}

function storageId(userId: string, recordId: string) {
  return `${userId}:${recordId}`;
}

function customerPairKey(customer: Pick<CustomerDirectoryEntry, "name" | "phone">) {
  const phone = customer.phone.replace(/\D/g, "").replace(/^0+/, "");
  return `${customer.name.trim().toLocaleLowerCase()}|${phone}`;
}

function dataRecordId(data: unknown, table: "wallets" | "sessions"): string {
  if (data && typeof data === "object") {
    const id = table === "sessions" && "date" in data ? data.date : "id" in data ? data.id : undefined;
    if (typeof id === "string") return id;
  }
  throw new Error(`Supabase returned a ${table} record without its application ID.`);
}

function isMissingSchemaColumn(error: { code?: string } | null): boolean {
  return error?.code === "42703";
}

function parseCustomer(
  data: unknown,
  favoriteColumn?: boolean | null,
): CustomerDirectoryEntry | null {
  if (
    data === null ||
    typeof data !== "object" ||
    !("id" in data) ||
    typeof data.id !== "string" ||
    !("name" in data) ||
    typeof data.name !== "string" ||
    !("phone" in data) ||
    typeof data.phone !== "string" ||
    !("lastUsed" in data) ||
    typeof data.lastUsed !== "string"
  ) {
    return null;
  }

  return {
    id: data.id,
    name: data.name,
    phone: data.phone,
    lastUsed: data.lastUsed,
    is_favorite:
      favoriteColumn ?? ("is_favorite" in data && data.is_favorite === true),
  };
}

function parseAnalyticsTransaction(
  value: unknown,
): CustomerAnalyticsTransaction | null {
  if (
    value === null ||
    typeof value !== "object" ||
    !("date" in value) ||
    typeof value.date !== "string" ||
    !("kind" in value) ||
    (value.kind !== "CASH_IN" &&
      value.kind !== "CASH_OUT" &&
      value.kind !== "TRANSFER" &&
      value.kind !== "EXPENSE") ||
    !("amount" in value) ||
    !("commission" in value)
  ) {
    return null;
  }
  return {
    date: value.date,
    customer:
      "customer" in value && typeof value.customer === "string"
        ? value.customer
        : "",
    phone:
      "phone" in value && typeof value.phone === "string" ? value.phone : "",
    kind: value.kind,
    amount: Number(value.amount) || 0,
    commission: Number(value.commission) || 0,
    walletCommission:
      "walletCommission" in value ? Number(value.walletCommission) || 0 : 0,
  };
}

export async function loadCustomerAnalyticsTransactions(
  user: User,
  startDate?: string,
  endDate?: string,
): Promise<CustomerAnalyticsTransaction[]> {
  const result = await fetchAllRows((from, to) => {
    let query = supabase
      .from("transactions")
      .select(
        "customer_name, phone_number, kind, amount, commission, transaction_date, data",
      )
      .eq("user_id", user.id)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
    if (startDate) query = query.gte("transaction_date", startDate);
    if (endDate) query = query.lte("transaction_date", endDate);
    return query.range(from, to);
  });

  if (isMissingSchemaColumn(result.error)) {
    const fallback = await fetchAllRows((from, to) =>
      supabase
        .from("transactions")
        .select("data")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
    );
    throwOnError(fallback.error);
    return (fallback.data ?? [])
      .map((record) => parseAnalyticsTransaction(record.data))
      .filter(
        (transaction): transaction is CustomerAnalyticsTransaction =>
          transaction !== null &&
          (!startDate || transaction.date >= startDate) &&
          (!endDate || transaction.date <= endDate),
      );
  }
  throwOnError(result.error);
  return (result.data ?? []).map((row) => ({
    date: row.transaction_date,
    customer: row.customer_name,
    phone: row.phone_number,
    kind: row.kind as LedgerTransaction["kind"],
    amount: Number(row.amount) || 0,
    commission: Number(row.commission) || 0,
    walletCommission:
      parseAnalyticsTransaction(row.data)?.walletCommission ?? 0,
  }));
}

type TransactionRow = {
  id: string;
  data: unknown;
  session_id?: string | null;
  created_at?: string;
  updated_at?: string | null;
};

async function fetchFilteredTransactionRows(
  userId: string,
  filter: { sessionDate?: string; startDate?: string; endDate?: string },
): Promise<TransactionRow[]> {
  const withEditTime = await fetchAllRows((from, to) => {
    let query = supabase
      .from("transactions")
      .select("id, data, session_id, created_at, updated_at")
      .eq("user_id", userId);
    if (filter.sessionDate) query = query.eq("session_id", filter.sessionDate);
    if (filter.startDate) query = query.gte("session_id", filter.startDate);
    if (filter.endDate) query = query.lte("session_id", filter.endDate);
    return query
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
  });
  const result = isMissingSchemaColumn(withEditTime.error)
    ? await fetchAllRows((from, to) => {
        let query = supabase
          .from("transactions")
          .select("id, data, session_id, created_at")
          .eq("user_id", userId);
        if (filter.sessionDate) {
          query = query.eq("session_id", filter.sessionDate);
        }
        if (filter.startDate) query = query.gte("session_id", filter.startDate);
        if (filter.endDate) query = query.lte("session_id", filter.endDate);
        return query
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to);
      })
    : withEditTime;

  throwOnError(result.error);
  return (result.data ?? []) as TransactionRow[];
}

function hydrateTransactionRows(
  userId: string,
  transactionRows: TransactionRow[],
  accounts?: LedgerData["accounts"],
): LedgerTransaction[] {
  const normalized = normalizeLedger({
    accounts,
    transactions: transactionRows.map((record) => record.data),
  });
  const rowsById = new Map<string, TransactionRow>();
  for (const row of transactionRows) {
    rowsById.set(row.id, row);
    if (
      row.data &&
      typeof row.data === "object" &&
      "id" in row.data &&
      typeof row.data.id === "string"
    ) {
      rowsById.set(row.data.id, row);
    }
  }
  return normalized.transactions.map((transaction) => {
    const stored = rowsById.get(transaction.id);
    const data =
      stored?.data && typeof stored.data === "object"
        ? (stored.data as Partial<
            LedgerTransaction & {
              createdAt?: string;
              recorded_at?: string;
              timestamp?: string;
            }
          >)
        : {};
    return {
      ...transaction,
      user_id: userId,
      session_id: stored?.session_id ?? data.session_id ?? transaction.date,
      created_at: validTimestamp(
        stored?.created_at,
        data.created_at,
        data.createdAt,
        data.recorded_at,
        data.timestamp,
        transaction.created_at,
      ),
      updated_at:
        validTimestamp(stored?.updated_at, data.updated_at, transaction.updated_at) ??
        null,
    };
  });
}

export async function loadSessionTransactions(
  user: User,
  sessionDate: string,
): Promise<LedgerTransaction[]> {
  const rows = await fetchFilteredTransactionRows(user.id, { sessionDate });
  return hydrateTransactionRows(user.id, rows);
}

export async function loadTransactionsByDateRange(
  user: User,
  startDate: string,
  endDate: string,
): Promise<LedgerTransaction[]> {
  const rows = await fetchFilteredTransactionRows(user.id, {
    startDate,
    endDate,
  });
  return hydrateTransactionRows(user.id, rows);
}

export async function loadLedgerSnapshot(
  user: User,
  sessionDate: string,
): Promise<LedgerSnapshot> {
  const [wallets, sessions, transactionRows] = await Promise.all([
    fetchAllRows((from, to) =>
      supabase
        .from("wallets")
        .select("id, data")
        .eq("user_id", user.id)
        .order("id", { ascending: true })
        .range(from, to),
    ),
    fetchAllRows((from, to) =>
      supabase
        .from("sessions")
        .select("id, data")
        .eq("user_id", user.id)
        .order("id", { ascending: true })
        .range(from, to),
    ),
    fetchFilteredTransactionRows(user.id, { sessionDate }),
  ]);

  throwOnError(wallets.error);
  throwOnError(sessions.error);

  const customersWithFavorite = await fetchAllRows((from, to) =>
    supabase
      .from("customers")
      .select("id, data, is_favorite")
      .eq("user_id", user.id)
      .order("id", { ascending: true })
      .range(from, to),
  );
  let customerRows: StoredCustomer[];
  if (isMissingSchemaColumn(customersWithFavorite.error)) {
    const customersWithoutFavorite = await fetchAllRows((from, to) =>
      supabase
        .from("customers")
        .select("id, data")
        .eq("user_id", user.id)
        .order("id", { ascending: true })
        .range(from, to),
    );
    throwOnError(customersWithoutFavorite.error);
    customerRows = (customersWithoutFavorite.data ?? []) as StoredCustomer[];
  } else {
    throwOnError(customersWithFavorite.error);
    customerRows = (customersWithFavorite.data ?? []) as StoredCustomer[];
  }

  const savedLedger = normalizeLedger({
    accounts: (wallets.data ?? []).map((record) => record.data),
    sessions: (sessions.data ?? []).map((record) => record.data),
    transactions: [],
  });
  savedLedger.transactions = hydrateTransactionRows(
    user.id,
    transactionRows,
    savedLedger.accounts,
  );
  const customerDirectory = customerRows
    .map((record) =>
      parseCustomer(
        record.data,
        "is_favorite" in record ? record.is_favorite : undefined,
      ),
    )
    .filter((customer): customer is CustomerDirectoryEntry => customer !== null);

  return { ledger: savedLedger, customers: customerDirectory };
}

type LedgerTable = "wallets" | "sessions" | "transactions" | "customers";

type DataRow = {
  id: string;
  data: unknown;
  session_id?: string | null;
  created_at?: string;
  updated_at?: string | null;
  is_favorite?: boolean | null;
};

type DataEntry = {
  id: string;
  data: unknown;
};

function applicationRecordId(table: LedgerTable, data: unknown): string {
  if (table === "customers") {
    const customer = parseCustomer(data);
    if (customer) return customer.id;
  } else if (table === "sessions" || table === "wallets") {
    return dataRecordId(data, table);
  } else if (data && typeof data === "object" && "id" in data) {
    const id = data.id;
    if (typeof id === "string") return id;
  }
  throw new Error(`Supabase returned a ${table} record without a valid ID.`);
}

async function loadRowsForMutation(
  table: LedgerTable,
  userId: string,
  transactionSessionIds?: string[],
): Promise<{
  rows: DataRow[];
  hasFavoriteColumn: boolean;
  hasUpdatedAtColumn: boolean;
}> {
  if (table === "customers") {
    const withFavorite = await fetchAllRows((from, to) =>
      supabase
        .from(table)
        .select("id, data, is_favorite")
        .eq("user_id", userId)
        .order("id", { ascending: true })
        .range(from, to),
    );
    if (!isMissingSchemaColumn(withFavorite.error)) {
      throwOnError(withFavorite.error);
      return {
        rows: (withFavorite.data ?? []) as DataRow[],
        hasFavoriteColumn: true,
        hasUpdatedAtColumn: false,
      };
    }
    const withoutFavorite = await fetchAllRows((from, to) =>
      supabase
        .from(table)
        .select("id, data")
        .eq("user_id", userId)
        .order("id", { ascending: true })
        .range(from, to),
    );
    throwOnError(withoutFavorite.error);
    return {
      rows: (withoutFavorite.data ?? []) as DataRow[],
      hasFavoriteColumn: false,
      hasUpdatedAtColumn: false,
    };
  }

  if (table === "transactions") {
    const withMetadata = await fetchAllRows((from, to) => {
      let query = supabase
        .from(table)
        .select("id, data, session_id, created_at, updated_at")
        .eq("user_id", userId);
      if (transactionSessionIds && transactionSessionIds.length > 0) {
        query = query.in("session_id", transactionSessionIds);
      }
      return query
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);
    });
    if (!isMissingSchemaColumn(withMetadata.error)) {
      throwOnError(withMetadata.error);
      return {
        rows: (withMetadata.data ?? []) as DataRow[],
        hasFavoriteColumn: false,
        hasUpdatedAtColumn: true,
      };
    }
    const withoutUpdatedAt = await fetchAllRows((from, to) => {
      let query = supabase
        .from(table)
        .select("id, data, session_id, created_at")
        .eq("user_id", userId);
      if (transactionSessionIds && transactionSessionIds.length > 0) {
        query = query.in("session_id", transactionSessionIds);
      }
      return query
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to);
    });
    throwOnError(withoutUpdatedAt.error);
    return {
      rows: (withoutUpdatedAt.data ?? []) as DataRow[],
      hasFavoriteColumn: false,
      hasUpdatedAtColumn: false,
    };
  }

  const result = await fetchAllRows((from, to) =>
    supabase
      .from(table)
      .select("id, data")
      .eq("user_id", userId)
      .order("id", { ascending: true })
      .range(from, to),
  );
  throwOnError(result.error);
  return {
    rows: (result.data ?? []) as DataRow[],
    hasFavoriteColumn: false,
    hasUpdatedAtColumn: false,
  };
}

async function applyTableChanges(
  table: LedgerTable,
  userId: string,
  before: DataEntry[],
  after: DataEntry[],
): Promise<void> {
  const beforeById = new Map(before.map((entry) => [entry.id, entry]));
  const afterById = new Map(after.map((entry) => [entry.id, entry]));
  const changedIds = new Set<string>();
  for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
    const oldEntry = beforeById.get(id);
    const newEntry = afterById.get(id);
    if (
      !oldEntry ||
      !newEntry ||
      JSON.stringify(oldEntry.data) !== JSON.stringify(newEntry.data)
    ) {
      changedIds.add(id);
    }
  }
  if (!changedIds.size) return;

  const transactionSessionIds =
    table === "transactions"
      ? Array.from(
          new Set(
            [...changedIds]
              .map((id) => {
                const entry = afterById.get(id) ?? beforeById.get(id);
                const tx = entry?.data as Partial<LedgerTransaction> | undefined;
                return tx?.session_id ?? tx?.date ?? null;
              })
              .filter(
                (sid): sid is string => typeof sid === "string" && sid.length > 0,
              ),
          ),
        )
      : undefined;

  const { rows, hasFavoriteColumn, hasUpdatedAtColumn } =
    await loadRowsForMutation(table, userId, transactionSessionIds);
  const remoteById = new Map(
    rows.map((row) => [applicationRecordId(table, row.data), row]),
  );

  for (const id of changedIds) {
    const oldEntry = beforeById.get(id);
    const newEntry = afterById.get(id);
    const existing = remoteById.get(id);
    if (!newEntry) {
      if (!existing) continue;
      const result = await supabase
        .from(table)
        .delete()
        .eq("user_id", userId)
        .eq("id", existing.id)
        .select("id")
        .maybeSingle();
      throwOnError(result.error);
      if (!result.data) {
        throw new Error(`Supabase did not delete ${table} record ${id}.`);
      }
      continue;
    }

    if (table === "customers" && !existing) {
      const newCustomer = parseCustomer(newEntry.data);
      if (
        newCustomer &&
        rows.some((row) => {
          const remoteCustomer = parseCustomer(
            row.data,
            "is_favorite" in row ? row.is_favorite : undefined,
          );
          return (
            remoteCustomer &&
            customerPairKey(remoteCustomer) === customerPairKey(newCustomer)
          );
        })
      ) {
        continue;
      }
    }

    const databaseId = existing?.id ?? storageId(userId, id);
    const values: Record<string, unknown> = {
      user_id: userId,
      id: databaseId,
      data: newEntry.data,
    };
    if (table === "customers" && hasFavoriteColumn) {
      const customer = newEntry.data as CustomerDirectoryEntry;
      values.is_favorite = customer.is_favorite;
    }
    if (table === "transactions") {
      const transaction = newEntry.data as LedgerTransaction;
      values.session_id = transaction.session_id ?? transaction.date ?? null;
    }

    if (existing) {
      if (table === "transactions") {
        const transaction = newEntry.data as LedgerTransaction;
        if (hasUpdatedAtColumn) {
          values.updated_at = transaction.updated_at ?? null;
        }
      }
      const result = await supabase
        .from(table)
        .update(values)
        .eq("user_id", userId)
        .eq("id", existing.id)
        .select("id")
        .maybeSingle();
      throwOnError(result.error);
      if (!result.data) {
        throw new Error(`Supabase did not update ${table} record ${id}.`);
      }
    } else {
      if (table === "transactions") {
        const transaction = newEntry.data as LedgerTransaction;
        values.created_at = transaction.created_at ?? new Date().toISOString();
        if (hasUpdatedAtColumn) {
          values.updated_at = transaction.updated_at ?? null;
        }
      }
      const result = await supabase.from(table).insert(values).select("id").single();
      throwOnError(result.error);
      if (!result.data) {
        throw new Error(`Supabase did not insert ${table} record ${id}.`);
      }
    }
    void oldEntry;
  }
}

export async function commitLedgerChanges(
  user: User,
  beforeLedger: LedgerData,
  nextLedger: LedgerData,
  beforeCustomers: CustomerDirectoryEntry[],
  nextCustomers: CustomerDirectoryEntry[],
) {
  const {
    data: { user: authenticatedUser },
    error: authError,
  } = await supabase.auth.getUser();
  throwOnError(authError);
  if (!authenticatedUser || authenticatedUser.id !== user.id) {
    throw new Error("The active Supabase user changed before ledger sync.");
  }

  await applyTableChanges(
    "wallets",
    user.id,
    beforeLedger.accounts.map((account) => ({ id: account.id, data: account })),
    nextLedger.accounts.map((account) => ({ id: account.id, data: account })),
  );
  await applyTableChanges(
    "sessions",
    user.id,
    beforeLedger.sessions.map((session) => ({
      id: session.date,
      data: session,
    })),
    nextLedger.sessions.map((session) => ({ id: session.date, data: session })),
  );
  await applyTableChanges(
    "customers",
    user.id,
    beforeCustomers.map((customer) => ({ id: customer.id, data: customer })),
    nextCustomers.map((customer) => ({ id: customer.id, data: customer })),
  );
  await applyTableChanges(
    "transactions",
    user.id,
    beforeLedger.transactions.map((transaction) => ({
      id: transaction.id,
      data: transaction,
    })),
    nextLedger.transactions.map((transaction) => ({
      id: transaction.id,
      data: transaction,
    })),
  );
}

async function findCustomerRow(user: User, customerId: string) {
  const {
    data: { user: authenticatedUser },
    error: authError,
  } = await supabase.auth.getUser();
  throwOnError(authError);
  if (!authenticatedUser || authenticatedUser.id !== user.id) {
    throw new Error("The active Supabase user changed before customer update.");
  }

  const withFavorite = await fetchAllRows((from, to) =>
    supabase
      .from("customers")
      .select("id, data, is_favorite")
      .eq("user_id", user.id)
      .order("id", { ascending: true })
      .range(from, to),
  );
  let rows: DataRow[];
  let hasFavoriteColumn = true;
  if (isMissingSchemaColumn(withFavorite.error)) {
    const withoutFavorite = await fetchAllRows((from, to) =>
      supabase
        .from("customers")
        .select("id, data")
        .eq("user_id", user.id)
        .order("id", { ascending: true })
        .range(from, to),
    );
    throwOnError(withoutFavorite.error);
    rows = (withoutFavorite.data ?? []) as DataRow[];
    hasFavoriteColumn = false;
  } else {
    throwOnError(withFavorite.error);
    rows = (withFavorite.data ?? []) as DataRow[];
  }

  const matches = rows.filter(
    (row) => parseCustomer(row.data)?.id === customerId,
  );
  const row =
    matches.find((candidate) => candidate.id === storageId(user.id, customerId)) ??
    matches[0];
  if (!row) {
    throw new Error(`Customer ${customerId} was not found in Supabase.`);
  }
  const customer = parseCustomer(
    row.data,
    "is_favorite" in row ? row.is_favorite : undefined,
  );
  if (!customer) {
    throw new Error(`Supabase returned an invalid customer record ${customerId}.`);
  }
  return { row, customer, hasFavoriteColumn };
}

export async function updateCustomerRecord(
  user: User,
  customer: CustomerDirectoryEntry,
): Promise<void> {
  const { row, hasFavoriteColumn } = await findCustomerRow(user, customer.id);
  const values: Record<string, unknown> = { data: customer };
  if (hasFavoriteColumn) values.is_favorite = customer.is_favorite;
  const result = await supabase
    .from("customers")
    .update(values)
    .eq("user_id", user.id)
    .eq("id", row.id)
    .select("id")
    .maybeSingle();
  throwOnError(result.error);
  if (!result.data) {
    throw new Error(`Supabase did not update customer ${customer.id}.`);
  }
}

export async function deleteCustomerRecord(
  user: User,
  customerId: string,
): Promise<void> {
  const { row } = await findCustomerRow(user, customerId);
  const { error } = await supabase
    .from("customers")
    .delete()
    .eq("user_id", user.id)
    .eq("id", row.id);
  if (error) {
    console.error("Delete customer error:", error);
    throw new Error(error.message);
  }
}
