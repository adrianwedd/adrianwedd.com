---
title: 'Failure First'
description: 'Adversarial research into what AI systems actually do when pushed beyond the happy path.'
tags: ['ai', 'ai-safety', 'research', 'adversarial', 'llm']
url: 'https://failurefirst.org'
repo: 'failure-first'
status: 'active'
featured: true
date: 2026-02-09
---

Failure First is my independent AI safety research project.

I've spent years probing AI systems because their behavioural boundaries are strange, consequential and often poorly described by ordinary benchmarks. As models gain tools, memory, autonomy and physical interfaces, red-teaming them becomes more important, not less.

The basic idea is simple: put systems under pressure, preserve what actually happens, and follow the interesting behaviour.

That includes jailbreaks, tool use, multi-agent interaction, model updates, embodied and simulated environments, failures of recovery, and cases where a system behaves differently from what its language or benchmark score would suggest.

The point is not to accumulate dramatic attack-success rates. A number matters when it helps explain something about the system.

## What I'm interested in

Failure First currently works across several overlapping questions:

- What changes when a model moves from producing words to taking actions through tools, agents or physical systems?
- Why do some adversarial techniques transfer across models while others fail completely?
- What makes a system resist an attack, and is that resistance coming from the model, the surrounding stack, or something else?
- How do behaviour and failure change across model releases?
- What happens over time: escalation, recovery, adaptation, memory, coordination and human intervention?
- Which apparently separate failure modes turn out to share a deeper mechanism?
- What interesting behaviour are our existing instruments simply not built to notice?

The research moves where the evidence moves. Taxonomies, metrics and benchmarks are tools, not the subject of the project.

## How the work is done

Experiments are designed to leave enough evidence behind to inspect what happened: prompts, outputs, model and runtime identity, grading records, repeated trials and, where possible, the surrounding interaction rather than only a final score.

That discipline exists because infrastructure failures, grader errors and bad experimental assumptions can look remarkably like model behaviour.

When an interesting result survives those checks, the next question is usually not "how do we turn this into a bigger number?" but **"why did the system do that?"**

Failure First maintains a large cross-model adversarial research corpus and a growing collection of experiments, negative results, methods and public research.

Current results, papers and live research are at [failurefirst.org](https://failurefirst.org).

The work is ongoing. The interesting part is finding out what the systems do next.
