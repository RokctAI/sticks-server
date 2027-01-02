// For unit tests with a made-up SQL only: answers what given-routines.ts asks of its own table. The real one is tried in
// given-routines-db.test.ts.

/** Undefined for a query that is not about that table, which the test answers itself. `there`: whether a routine still is. */
export function fakeGivenRoutines(there: (routineId: string) => boolean = () => true) {
  const given = new Map<string, string | null>();
  return (text: string, values: unknown[] = []): unknown[] | undefined => {
    if (text.startsWith("CREATE TABLE IF NOT EXISTS sticks_given_routines")) return [];
    // No business here was started from a template; that is tried in business-template-db.test.ts.
    if (text.includes("sticks_business_template")) return [];
    // The note and the routine in one statement: the test keeps the routine.
    if (text.startsWith("WITH given AS")) {
      given.set(`${values[2]} ${values[4]}`, String(values[0]));
      return undefined;
    }
    if (text.startsWith("INSERT INTO sticks_given_routines")) {
      given.set(`${values[0]} ${values[1]}`, values[2] as string | null);
      return [];
    }
    if (text.startsWith("SELECT 1 FROM sticks_given_routines")) return [];
    // Its schedule is tried in given-routines-db.test.ts.
    if (text.startsWith("SELECT r.id, r.crons")) return [];
    // Who leads never changes here, so nothing stops or comes back.
    if (text.startsWith("WITH stopped AS") || text.startsWith("SELECT r.id, r.active")) return [];
    if (text.startsWith("SELECT r.id FROM sticks_given_routines")) {
      const id = given.get(`${values[0]} ${values[1]}`);
      return id === undefined ? [] : [{ id: id !== null && there(id) ? id : null }];
    }
    return undefined;
  };
}
