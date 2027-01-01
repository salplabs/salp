/** Runners in CI are slower, and share the machine with the tests of other packages. */
export const SLOWER = process.env.CI ? 3 : 1
