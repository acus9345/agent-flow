# How Agent Flow weighs models by plan usage

Agent Flow chooses models by how fast they use a subscription plan's usage limits, not by API prices. Most people run Claude Code and Antigravity on a plan, so the cost that matters is how much of the 5-hour and weekly limits a run uses.

API prices get the order right, but they make Haiku and Fable look about half as heavy as they are. With Sonnet 5.6 as 1, API input prices put Haiku 5.5 at 0.05, Opus 5.6 at 2 and Fable 5.2 at 4. On the plan, they measured about 0.09, 2 and 7.7.

## Where the weights are used

- **Auto mode's rules** in `hooks/prompts.ts`, generated into `skills/agent-flow-run/SKILL.md`: the bullet "Weigh models by plan usage, not API price".
- **Thorough depth** in the same files. Hunters run side by side, so on a Claude plan they use Opus rather than Fable. Max depth still uses the strongest model throughout: it is the setting people choose when they accept the highest cost.
- **The chart guide** in `cli/GUIDE.md`, section 3, "Route model and effort by difficulty".

The weights are guidance for the agent that builds the chart. No code computes with them, and Agent Flow doesn't meter usage.

## Claude plans

**These weights are not official.** Anthropic publishes no per-model weights. The current ones are one person's measurement: one Max 5x account on 22 December 2026, read off the 5-hour meter in 1% steps, with several models read only once. Treat them as a rough guide that may already be out of date.

Anthropic's only statement on this is about Fable. Its help page on Fable says Fable models "use [weekly limits] faster than other Claude models", and that "you can use up to 50% of your weekly usage limits on Fable models at no extra cost" on Max, Ultra and premium seats ([Claude Fable models on your plan](https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan), checked 21 December 2026). On Pro and standard Team seats, Fable is not part of the plan's usage limits.

### Current models, December 2026

Plan usage per input token, relative to Haiku 5.5 in requests under 100,000 tokens:

| Model | Weight | Input tokens per 1% of the 5-hour meter | Readings |
|---|---|---|---|
| Haiku 5.5, requests under 100,000 tokens | 1 | about 5.2–5.6 million | two |
| Haiku 5.5, requests over 100,000 tokens | about 5.5 | see below | a separate run |
| Sonnet 5.6 | about 11 | about 500,000 (475,000 in 153,000-token requests) | two sizes |
| Sonnet 5.5 | about 12.5 | about 430,000 | one |
| Opus 5.6 | about 21 | about 260,000 (±15%) | four, pooled |
| Opus 5.5 | about 22 | about 240,000 | one |
| Fable 5.2 | about 84 | about 64,000 | one |

With Sonnet 5.6 as 1, that is Haiku 0.09, Opus about 2 and Fable about 7.7. The differences between 5.5 and 5.6 are within the error, so Agent Flow gives both the same weight.

**Haiku has two rates.** In a separate run the same day, Haiku 5.5 used about 5.5 times more per token in requests over 100,000 tokens. That fits its API price: $0.10 per million input tokens for prompts up to 100,000 tokens and $0.50 above that, charged on the whole request. Cache reads count toward the 100,000. Sonnet 5.6 showed no such step.

How it was measured: a proxy logged each request's tokens and the plan's utilization header. Each reading started right after the meter moved by 1%, sent a burst of large requests with caching off and replies of about 4 tokens, then filled up with small Haiku requests until the meter moved again.

Caveats:

- **Only the ratios are safe to use.** The evening before, the same account's meter moved about twice as fast for the same tokens. The reason is unknown.
- The ratios shift too. That evening's rougher run, with other sessions using the account, put Opus 5.5 at about 1.5 times Sonnet 5.5 and Fable 5.2 at about 5.3 times.
- Only input tokens were measured. The output and cache weights below come from the older measurement.
- It was measured on Max 5x only, and on the 5-hour meter, not the weekly one.
- Fable also counts against its own "up to 50% of weekly" allowance, which was not measured.

### Older models and token types, September 2026

These come from another unofficial measurement: [Claude Code の使用量はどう数えられているのか](https://zenn.dev/tksfjt1024/articles/25c0ab111c277c), by tksfjt1024, published 1 October 2026. The author measured one Max 20x account in September 2026 in much the same way, and says the calculation changed without notice three times that month.

Plan usage per token, relative to Haiku 4.5:

| Model | Weight |
|---|---|
| Haiku 4.5 | 1 |
| Sonnet 5, Sonnet 5.5 | 1.5 |
| Opus 5.5 | 2.2 |
| Opus 5 | 2.75 |
| Fable 5.1 | 10 |

**Don't mix the two tables.** This one counts from Haiku 4.5, which is a much heavier model on the plan than Haiku 5.5. Agent Flow used to assume the two weighed the same, and so said that Haiku saves only about half against Opus. That is true of Haiku 4.5 but not of Haiku 5.5, which is what `haiku` runs now. Between Sonnet, Opus and Fable, the two tables roughly agree (1 : 1.5 : 6.7 here).

Weight per token type, relative to an input token:

| Token type | Weight |
|---|---|
| Input | 1 |
| Output | 5 |
| Cache write (5-minute and 1-hour) | 1.25 |
| Cache read | 0.025 |

The article's formula for one request is: model weight × (input + 1.25 × cache write + 5 × output + 0.025 × cache read). The token-type weights were measured on only a few models (cache write on Opus 5 alone). Agent Flow assumes they still hold for the current ones.

### What follows for choosing models

- **Haiku costs the plan very little:** about 1/21 of Opus and 1/11 of Sonnet per token, in requests under 100,000 tokens. Use it freely for mechanical steps (watching CI, running a fixed command, formatting).
- **Low cost is no reason to give Haiku the core work.** These numbers say what a token costs, not whether the model is good enough for the step. Decide that first.
- **Keep a Haiku agent's context under 100,000 tokens.** Above that it still costs only about a quarter of Opus per token, but 5.5 times its own low rate, on every token of the request. Give it one short job rather than a long session.
- **Opus costs about twice what Sonnet does.** It goes on the core work. Sonnet is worth it for well-specified parts that don't need Opus.
- **A Fable token uses about 4 times the plan usage of an Opus token.** Fable is for the one step that needs it most. Never use it for agents that run many times or side by side. When the session runs on Fable, subagents get `opus` rather than `inherit`, which would put each of them on Fable.
- **Output costs about 5 times input, and cache reads almost nothing.** Long replies and high effort (more thinking, which is output) cost the most. Resuming an agent that already read the files is cheap; a fresh agent pays again to load its context.

## Antigravity plans

**These weights are not official either.** Google publishes no per-model weights. The numbers below come from community measurements, which disagree on Carbon by a factor of 2.

What Google says, checked 21 December 2026:

- Antigravity has two quota groups: the Gemini models, and the Claude models (Agent HUD calls the second group "Claude and GPT models"). Each group has a five-hour limit and a weekly limit, and the models in a group share them ([models](https://antigravity.google/docs/models/), [plans](https://antigravity.google/docs/plans.md)).
- Gemini usage is "drawn down according to API pricing", and the non-Gemini models "remain on a separate fixed rate limit" ([Changes to Antigravity plans](https://www.antigravity.google/blog/changes-to-antigravity-plans), 19 May 2026).
- A forum reply on 9 December 2026, written as if by Google but not labelled as staff, says "each model has its own compute and quota weighting" and that exact weightings are not published ([thread 209009](https://discuss.ai.google.dev/t/google-ai-pro-quota-i-reproduced-1-20-per-weekly-percentage-point-on-neon-high-but-measured-0-40-on-carbon-is-this-expected/209009)).

API list prices per million tokens, input / output ([AI Studio pricing](https://aistudio.google.com/docs/pricing), standard tier): Carbon $4 / $20, Neon $3 / $15, Hydrogen and Helium $1.50 / $7.50.

Community measurements of quota used per list-price dollar:

- **Yiji_Kong**, Ultra 5×, single-turn prompts with no cache reads, 13 November 2026 ([thread 196351](https://discuss.ai.google.dev/t/gemini-4-argon-draws-antigravity-quota-at-3x-gemini-3-8-flash-per-published-dollar-clean-a-b-same-bucket/196351)): Hydrogen 1×, Gemini 3.8 Flash 1×, Carbon 3×, Argon 3×. This measurement priced Carbon at $2 / $10, its batch price, so at the standard price Carbon would come out at about 1.5×.
- **zu_chen**, AI Pro, six identical prompts read from `/usage`, 3 December 2026 ([thread 209009](https://discuss.ai.google.dev/t/google-ai-pro-quota-i-reproduced-1-20-per-weekly-percentage-point-on-neon-high-but-measured-0-40-on-carbon-is-this-expected/209009)): about $1.20 of usage per weekly percentage point on Neon High, and about $0.40 on Carbon. That makes Carbon about 3 times Neon per dollar.
- **Wokey**, an API reseller with a commercial interest, 23 Pro and 33 Ultra accounts, 1–5 December 2026 ([wokey.ai](https://wokey.ai/antigravity-limits)): a Pro week holds about $121 of Neon, $109 of Hydrogen or $40 of Carbon at API prices. By their account, Carbon uses 4 times Neon's quota and 8 times Hydrogen's for the same tokens.

Gemini plan usage per token, relative to Hydrogen, as Agent Flow uses it:

| Model | Weight | Basis |
|---|---|---|
| Hydrogen | 1 | Baseline. Matches its list price in all measurements. |
| Helium | about 1 (assumed) | Same list price as Hydrogen. Not measured. |
| Neon | about 2 | Twice Hydrogen's list price, used at about list price. |
| Carbon | about 4 to 8 | 4 if the "3× per dollar" figures used the batch price, 8 if they used the standard price, which matches Wokey's figure. |
| Orchestrator (Neon or Carbon) | like its planner model | Not measured. One November test gave Orchestrator (Carbon) 3× per dollar, like Carbon. |

Effort level: one measurement found that Carbon Low and Carbon High cost the same per token (thread 209009). Higher effort costs more only because it produces more tokens. Google's effort docs don't mention quota.

The Claude models in Antigravity can't be weighed against the Gemini ones, because they draw on their own pool. That pool is small: one Ultra 5× account measured about $12–13 of Opus 5.5 High usage per five-hour window (Wokey), and users report that one Opus prompt can empty it ([thread 205661](https://discuss.ai.google.dev/t/usage-credit-of-opus-5-5-model-in-antigravity-used-up-extremely-fast/205661)).

What follows for choosing models, for Antigravity as the host or with `--runner antigravity`:

- **Neon goes on the core work** and Hydrogen on side steps. Neon costs the quota about twice what Hydrogen does per token.
- **Carbon goes on the one step that needs it,** never on hunters or parallel agents. It costs 2 to 4 times what Neon does per token.
- **Effort is not free.** It doesn't change the rate, but higher effort writes more tokens.
- **Antigravity's Claude models are for single steps.** Their separate pool runs out fast, though using them leaves the Gemini quota untouched.

Agent HUD can't measure these weights from your own history. It records tokens per model but keeps no record of the quota over time to compare them against.

## For comparison: API prices

API list prices per million tokens, from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing), checked 22 December 2026. Agent Flow does not use these to choose models.

| Model | Input | Output |
|---|---|---|
| Haiku 5.5 (prompts up to 100,000 tokens; $0.50 / $2.50 above that) | $0.10 | $0.50 |
| Sonnet 5.6, Sonnet 5.5 | $2 | $10 |
| Opus 5.6, Opus 5.5 | $4 | $20 |
| Fable 5.2 | $8 | $40 |

## Updating these numbers

When a newer measurement or an official figure appears, change the table here and the matching sentences in `hooks/prompts.ts` (Auto mode's and Thorough's model bullets) and `cli/GUIDE.md`, then run `node cli/build-run-skill.mjs`.
