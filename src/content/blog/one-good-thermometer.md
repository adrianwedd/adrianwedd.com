---
title: 'One Good Thermometer'
description: 'A job description, eighty-two years of ocean data, a swarm of argumentative AI agents, and one long day down the IMOS rabbit hole.'
date: 2026-12-05
tags: ['data', 'visualisation', 'ai', 'research', 'tasmania', 'marine']
draft: false
ogImage: '/og/blog/one-good-thermometer.png'
---

Yesterday a recruiter sent me a position description for a Data Engineer role with Australia's Integrated Marine Observing System.

I had never really looked at IMOS before, so I went looking at the data.

A few hours later I was somewhere inside an eighty-two-year temperature record from the Maria Island National Reference Station, reading the code that generates one of its derived products and arguing with several AI models about whether a sensor fault could invalidate a particular interpretation.

By the end of the day, this existed:

**[One Good Thermometer](https://thermometer.wedd.au/)**

It started with one apparently simple number: across the 884-day window from 19 November 2023 to 20 April 2026, water near 20 metres depth at Maria Island exceeded the **published 1944–2023 marine-heat threshold on 44% of days**.

That sounded extraordinary. It is also true.

But the same 884-day window comes out at **30%** against a year-balanced 1991–2020 climatology, about **25%** against baselines built from the recent mooring era, and **17%** after removing a fitted long-term trend before applying the 1991–2020 baseline.

Same water. Same days. Different defensible questions.

That seemed worth making visible rather than burying in a methods section.

## Above what?

A marine heatwave threshold is relative to a reference climate. Compare today's ocean with the whole historical record and you get one answer. Compare it with a more recent climate and you get another. Ask how unusual the remaining variation is after fitting out long-term warming and you get another again.

The water does not change when you change the baseline. The question does.

So the analysis became an interactive page. Change the reference climate and watch the same days cross back and forth over the threshold. Turn eighteen years of daily observations into a three-dimensional landscape. Move down the water column. Look at the temperature record not only as a history of the ocean, but as a history of how the ocean was observed.

Before 2008, people went to sea and lowered instruments from a boat every few weeks. Then a mooring went in and started watching almost continuously. Sensors changed. Their depths changed. Moorings leaned in strong currents. Instruments disagreed. Quality-control systems made decisions. Algorithms interpolated between observations.

The ocean was changing. So was the observer.

## When the data argues back

One derived temperature product was more than 99% empty.

My first reaction was that something must be broken. Inspection of the generating code gave a much more interesting answer: it refuses to interpolate between observations more than 50 metres apart. At Maria Island, the relevant sensors are usually about 64 metres apart.

The product is mostly empty because the algorithm is declining to invent temperatures through a large volume of water nobody measured.

Elsewhere, a seabed current profiler developed a temperature fault for roughly fifty days while a neighbouring temperature sensor remained sane. The public quality-controlled file still labels those temperature observations as good.

That sounds like a QC failure until you ask what the public evidence actually establishes. I haven't seen the raw instrument file, deployment notes or operator records, and I don't know whether the fault was already understood internally. What I can say is simply that the published files behave this way. Anything stronger needs evidence I don't have.

That distinction became a theme.

## Herding crack-smoking cats

AI agents did a great deal of the implementation, analysis and review. That isn't the interesting part.

The interesting part was getting them to disagree productively.

I chose the questions and evidence boundaries, sent different models after the same claims from different directions, decided which objections deserved experiments rather than prose, and repeatedly refused to accept “finished” when the evidence still had loose ends.

The agents found things. They also produced extremely plausible bullshit.

Independent reviews caught an incorrect statistical inference about overlapping confidence intervals. Another model found that an attractive explanation for the near-empty product was wrong. A quantitative claim about current-speed error went beyond what had actually been established. A newly discovered depth anomaly exposed contamination in my own derived time series.

Then the first sensitivity test of that contamination contained another bug: it removed the suspect observations but forgot to refit the thresholds supposedly being tested. Two independent frontier models found the same mistake. The test suite was green because **the regression test faithfully asserted the wrong answer**.

That was not an embarrassing exception to the workflow.

**It was the workflow.**

Claims got weaker. Numbers changed. Attractive explanations disappeared. The central warming result kept surviving.

That is a much more interesting use of AI to me than having a model produce code quickly. The useful capability is being able to herd a collection of statistical cats into a process where plausible nonsense gets caught before somebody mistakes it for knowledge.

## One good thermometer

There is a temptation with a sufficiently long environmental record to imagine a direct line from instrument to truth: put one good thermometer in the sea, wait eighty years, read what happened.

But between the ocean and the conclusion sits an entire chain: the water, the instrument, the clock, the boat, the sampling programme, the calibration, the quality flags, the algorithm, the statistical baseline, the visualisation, and finally the person deciding what question to ask.

None of that makes the measurement useless. The Maria Island record says something remarkably robust: temperature near 20 metres has warmed by roughly **0.2 °C per decade** across the long record.

That conclusion survives quite a lot of abuse.

What surprised me was how much else appeared once I stopped treating the record as a column of temperatures and started treating it as an observing system.

The closer I looked, the less the ocean resembled a single number.

**[Explore One Good Thermometer →](https://thermometer.wedd.au/)**
