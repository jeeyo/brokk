// The local stack's Radicale accounts (test/fakes/radicale/users). Test
// passwords only; nothing here is the owner's.

export const RADICALE_TEST_ACCOUNTS = {
  owner: { user: "owner", password: "owner-dev-password" },
  brokk: { user: "brokk", password: "brokk-dev-password" },
  c5test: { user: "c5test", password: "c5-local-only-password" },
} as const;
