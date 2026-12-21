# How Agent Flow weighs models by plan usage

Agent Flow chooses models by how fast they use a subscription plan's usage limits, not by API prices. Most people run Claude Code and Antigravity on a plan, so the cost that matters is how much of the 5-hour and weekly limits a run uses.

API prices give a misleading picture of that. Per token, Haiku 5.5 costs 1/40 of Opus 5.5 on the API, but on a Claude plan Haiku 4.5 uses about half as much as Opus 5.5.

## Where the weights are used

- **Auto mode's rules** in `hooks/prompts.ts`, generated into `skills/agent-flow-run/SKILL.md`: the bullet "Weigh models by plan usage, not API price".
- **Thorough depth** in the same files. Hunters run side by side, so on a Claude plan they use Opus rather than Fable. Max depth still uses the strongest model throughout: it is the setting people choose when they accept the highest cost.
- **The chart guide** in `cli/GUIDE.md`, section 3, "Route model and effort by difficulty".

The weights are guidance for the agent that builds the chart. No code computes with them, and Agent Flow doesn't meter usage.

## Claude plans

**These weights are not official.** They are one person's measurement: one Max 20x account in September 2026, read off the usage display in 1% steps. The author says the weights changed three times that month. Anthropic publishes no per-model weights. Treat them as a rough guide that may already be out of date.

Anthropic's only statement on this is about Fable. Its help page on Fable says Fable models "use [weekly limits] faster than other Claude models", and that "you can use up to 50% of your weekly usage limits on Fable models at no extra cost" on Max, Ultra and premium seats ([Claude Fable models on your plan](https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan), checked 21 December 2026). On Pro and standard Team seats, Fable is not part of the plan's usage limits.

The numbers Agent Flow uses come from one unofficial measurement: [Claude Code の使用量はどう数えられているのか](https://zenn.dev/tksfjt1024/articles/25c0ab111c277c), by tksfjt1024, published 1 October 2026. The author measured a Max 20x plan with Claude Code in September 2026. A proxy logged each request's tokens and the plan's utilization headers, and the author counted how many tokens moved the usage display by 1%.

Plan usage per token, relative to Haiku 4.5:

| Model | Weight |
|---|---|
| Haiku 4.5 | 1 |
| Sonnet 5, Sonnet 5.5 | 1.5 |
| Opus 5.5 | 2.2 |
| Opus 5 | 2.75 |
| Fable 5.1 | 10 |

Weight per token type, relative to an input token:

| Token type | Weight |
|---|---|
| Input | 1 |
| Output | 5 |
| Cache write (5-minute and 1-hour) | 1.25 |
| Cache read | 0.025 |

The article's formula for one request is: model weight × (input + 1.25 × cache write + 5 × output + 0.025 × cache read).

Caveats, all from the article:

- It was measured on Max 20x only, not on Pro or Max 5x.
- The calculation changed without notice in mid-September 2026, three times that month, and it can change again.
- Token-type weights were measured on only a few models (cache write on Opus 5 alone).
- Fable also counts against its own "up to 50% of weekly" allowance, which the article doesn't cover.
- Haiku 5.5 and Fable 5.2 were not measured. Agent Flow assumes they weigh about the same as Haiku 4.5 and Fable 5.1.

What follows for choosing models:

- **Opus 5.5 costs the plan only about 1.5 times what Sonnet 5.5 does.** It goes on the core work.
- **Haiku saves about half against Opus,** not the 40 times API prices suggest. It is worth it for mechanical steps (watching CI, running a fixed command, formatting), not for the workers on the main task.
- **A Fable token uses about 4.5 times the plan usage of an Opus 5.5 token.** Fable is for the one step that needs it most. Never use it for agents that run many times or side by side. When the session runs on Fable, subagents get `opus` rather than `inherit`, which would put each of them on Fable.
- **Output costs 5 times input, and cache reads almost nothing.** Long replies and high effort (more thinking, which is output) cost the most. Resuming an agent that already read the files is cheap; a fresh agent pays again to load its context.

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

API list prices per million tokens, from [Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing), checked 21 December 2026. Agent Flow does not use these to choose models.

| Model | Input | Output |
|---|---|---|
| Haiku 5.5 (prompts up to 100,000 tokens; $0.50 / $2.50 above that) | $0.10 | $0.50 |
| Sonnet 5.5 | $2 | $10 |
| Opus 5.5 | $4 | $20 |
| Fable 5.2 | $8 | $40 |

## Updating these numbers

When a newer measurement or an official figure appears, change the table here and the matching sentences in `hooks/prompts.ts` (Auto mode's and Thorough's model bullets) and `cli/GUIDE.md`, then run `node cli/build-run-skill.mjs`.
