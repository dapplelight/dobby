---
title: "Glossary"
description: "The Dobby words you meet in the dashboard, the terminal and these docs, each with a link to the page that explains it."
sidebar: { group: Reference, order: 3 }
---
## 5-hour window

Your plan also has a 5-hour limit. Dobby spreads the week across these windows so one busy window does not use up the week. [More](pacing.md#the-5-hour-window)

## Backlog

Tickets that are written but not queued. Nothing is built until you or the Engineering Manager queues one. [More](how-it-works.md#tickets)

## Billing

Plan mode runs on the part of your Claude plan you do not use. API key mode spends dollars, with a daily cap. [More](billing.md#which-one)

## Builder

The role that writes the code for a ticket, on its own branch, inside the sandbox. [More](roles.md#builder)

## Chief of Staff

The role that sends you a short brief every morning and evening. [More](roles.md#chief-of-staff)

## Classifier

What decides which safety category a change belongs to, such as payments or auth. The model is the default. [More](safety-categories.md#categories)

## Coach

Each night, reads the team's failed builds and the Code Reviewer's findings, and looks for one mistake that keeps coming back (three times in seven days by default; you can change that). If it finds one, it proposes a fix as a pull request you approve. If nothing repeated, it posts nothing. Turn it off with `coach.enabled`. [More](roles.md#coach)

Talent Scout: now called Coach.

## Code Reviewer

The role that reviews every pull request Dobby opens and posts its findings on GitHub. [More](roles.md#code-reviewer)

## Done when

The line the Tester checks the finished work against. [More](how-it-works.md#tickets)

## Engineering Manager

The role that plans the work. It moves tickets from the backlog to the queue and writes new ones. [More](roles.md#engineering-manager)

## Goals

The larger outcomes your tickets belong to. They come from GitHub milestones or the Goals list in a project's dobby.md. [More](how-it-works.md#goals)

## Ideas

Suggestions from the Product Manager, the Engineering Manager and Coach. Turn one into a ticket or dismiss it. [More](roles.md#product-manager)

## Merging

The minimum every merge must meet: merge on its own, a strict review first, or you merge it yourself. [More](what-waits.md#the-floor-for-every-merge)

## Needs you

Things Dobby will not do alone: a merge you asked to approve, a deploy, or a question from a builder. [More](what-waits.md#needs-you)

## Paused

Stopped on purpose. A pause can cover everything, one part, one project or one ticket, and ends when you resume it. [More](pause-and-resume.md#pause-one-part)

## Product Manager

The role that ranks problems against your goals and writes idea cards and specs for large tickets. [More](roles.md#product-manager)

## Queue

Tickets marked ready, in the order builders will take them. Reorder it to change what gets built first. [More](how-it-works.md#tickets)

## Ready

Queued and waiting for a free builder. [More](how-it-works.md#tickets)

## Review cap

How much of the 5-hour window reviews may use. It can be higher than the builders' share, because reviews unblock merges. [More](config.md#reviewcap)

## Safety preset

How much Dobby may merge without you. Balanced, Strict or Autonomous. You can override single categories. [More](what-waits.md#safety-presets)

## Size

S, M or L, a rough measure of how big a ticket is. It sets how much of your week Dobby expects the ticket to use. [More](write-a-ticket.md#pick-a-size)

## Stop at

The share of your weekly plan Dobby may use. The rest of the week is yours. [More](pacing.md#the-weekly-cap)

## Supporting role

A smaller role that runs only when a ticket or a command needs it. [More](roles.md#supporting-roles)

## Tester

The role that checks a finished build against the ticket's done-when line. It can read files but not change them. [More](roles.md#tester)

## Ticket

A unit of work with a project, a title, a done-when line, a size and a priority. Everything Dobby builds starts as one. [More](how-it-works.md#tickets)
