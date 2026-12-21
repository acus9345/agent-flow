---
name: hard-tests
description: How to test code whose bugs hide from example tests - concurrency, distributed or replicated state, retries and crash recovery, simulators, parsers, query engines, schedulers, caches, file formats, or anything that must match an existing standard or program. Load it before building or reviewing such code. Not for UI, wording, config or simple fixes.
---

# Hard tests

Example tests written by the author share the author's blind spots. For this kind of code, let generated inputs and an independent source of truth find the bugs. Build the harness early, right after the first version that runs, and fix from what it reports.

## 1. Find a source of truth

Use the strongest one available:

1. **A reference program.** When the code must behave like something that already exists (a database, a shell tool, a language built-in, a standard library), run both on the same inputs and compare. Check what the runtime and the machine already have before writing expected values by hand. A ban on using it in the product does not ban it in tests, unless the task says so. A well-known library that does the same job (a parser, a regex engine, a codec) works too: install it in a scratch folder outside the project when the product may not depend on it. Use it as a black box: run it and compare the output. Copy none of its code, internal names, regexes or tables into the project, not even in comments: a task that bans depending on it nearly always bans copying from it too, and graders search for those names. Names you remember count too: before you finish, list the internal names you know from its source (constants, helpers, regex tokens) and search the project for them.
2. **A simple model.** A slow, obvious version (a plain map, a sorted array, brute force) that must give the same answers.
3. **Laws.** Parse then print then parse; encode then decode; same result in any order; totals that must not change; doing it twice equals doing it once.

Never take the expected value from the code under test.

## 2. Cover everything the spec names, before going deep

Most missed bugs sit in areas nobody generated cases for, not in the corners of areas that were tested well.

- **List the ground first.** Write down every feature, option, operator, command and limit the spec names. Where the spec points to an existing standard or program, take the list from that too. Each line gets generated cases, not one example. Keep the list with the harness and have it print cases and failures per line, so a line with none is easy to see. **A script you wrote out by hand is an example, however long: a line counts as covered only when its cases come from a seed.** The areas that are awkward to generate (state, side effects, several objects acting on each other) are the ones that usually get only scripts, so write those generators first.
- **Let the generator combine options freely.** Don't filter out combinations that look wrong. Wrong order, wrong type, wrong state and contradictory options are cases too: "both refuse it" is a result to compare. Accepting what should be refused is as much a bug as a wrong answer.
- **For anything with state, generate command sequences.** Any command may come at any point, including before its usual partner, twice, or after a failure. Build each sequence by drawing commands at random from the full list, 10 to 40 at a time, over a small set of names so that they collide. Compare the result and the visible state after every command, counters included.
- **Run every kind of operation at the largest size the spec names**, each with its own time limit, including the ones where two large inputs meet. A fast benchmark of one shape says nothing about the others.
- **Compare exactly:** type, format, order and side effects, error types and messages included, not only the value.

With a source of truth, the harness can be written from the spec alone, before the code runs. When several agents build, make it one agent's part: whoever did not write the code has different blind spots.

## 3. Generate many cases

- Run each scenario with **hundreds of seeds**, not one. Random timing, faults and input all come from the seed, and a failure prints its seed. One passing seed says almost nothing: a bug in 10% of runs passes nine times in ten.
- Generate per feature, then mix features: most bugs sit where two meet. Include empty, missing, null, duplicate, negative, huge and wrong-type values, and calls that must fail.
- **For anything recursive (expressions, patterns, types, queries, nested formats), generate trees, not flat lists.** Any slot may hold any form, two to four levels deep, with the optional parts (defaults, computed names, rest, wrappers) turned on at random at every level. Bugs hide where one form sits inside another, which a flat generator never builds.
- **With a reference, count separately the inputs it accepts and yours refuses, and get that count to zero first.** One wrong refusal loses the whole input, not one line of it.
- **Check data tables in full.** Where the product carries a table the reference also has (character properties and case mappings, multi-character sequences such as emoji, keyword, opcode or error-message lists), compare every entry with the reference, not a sample, and keep that check in the suite. A table written from memory or from a partial download misses whole families, and random input rarely lands on them.
- **Give limits their own cases:** the deepest nesting, the longest input and the most items the reference handles, with the time each takes on both. Stack overflows and slow paths only show there.
- Report the failure rate by area, and fix the biggest area first. One cause often explains many failures. Keep going until new seeds stop finding failures or the remaining ones are named in the report.
- Keep the harness fast, under a minute. Run one test process at a time, each with a time limit and a memory cap (for Node, `--max-old-space-size=2048`), and stop the processes you start: several agents fuzzing at once can use up the machine's memory. Keep a smaller fixed set of seeds in the normal test suite.

## 4. Check both kinds of promise

- **Nothing bad happens:** invariants hold after every step, not only at the end.
- **The good thing does happen, by itself:** stop the faults, send **no new request**, let time pass, then check that every accepted write is visible everywhere, every waiting call has settled, every queue is empty and no timer or lock is left. A test that sends one more request first hides a system that is stuck until it gets one.

For each kind of state change (start, stop, takeover, retry, timeout, recovery, cancel), ask: what was half done at that moment, and who finishes it if nothing else arrives?

Then test it, because a random run that goes quiet once at the end rarely ends on that moment. **Give each kind of state change its own seeded test:** accept one last request, force the change straight after it (before the rest of the system has heard the result), stop the faults, send nothing more, and check. Run it with hundreds of seeds, and count how often the change really happened after the last request: a count near zero means that the promise was not tested. Reads can finish half-done work too, so don't send any before the check.

## 5. Break it at every point

- Inject the fault before and after each step of an operation, in turn, not at one convenient moment.
- Try one-sided faults: the request arrives but the reply is lost; A reaches B but B does not reach A.
- Combine two: a crash during recovery, a retry during a takeover.

## 6. Check the harness

Break the code on purpose in two or three places and confirm that the harness fails. A harness that never failed is not evidence.

## Reviewing such work

Start with the list, not the code: which lines have no generated cases or only hand-written scripts, and which were only run at small size or only with valid input? Run those yourself against the source of truth, and report them first. For each bug found, ask for the generator to be widened so that it finds the whole family, not only a test for the one case. When a round finds only rare corners of something already covered, stop there and spend the time on the least covered lines.

## Report

Say which source of truth was used, how many cases and seeds ran, the failure rate at the end by area, and what is still known to be wrong.
