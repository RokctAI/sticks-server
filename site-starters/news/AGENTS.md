# How to work on this site

Stories and settings stand under `content`. Change those, and leave the rest alone unless the owner asks for a new look.

## A new story: `content/posts/a-short-name.md`

The file's name is the story's address: small letters, numbers and single hyphens.

```
---
title: What happened, in one line
date: 2027-01-31
summary: What the reader learns, in one or two sentences of at most 220 characters.
topic: news
checked: 2027-01-31
---
The story, in Markdown. End with a heading called Sources and a link to each one.
```

- `topic` is one of the topics in `content/site.json`.
- `checked` is the day on which the fact checker passed the story. Whoever wrote it never fills this in.
- `by`: whose name stands above it, when the owner wants one.
- `sponsor`: who paid for the story. The site then marks it, and marks its links as paid. Never leave it out of a paid story.
- `picture`, `picture_alt` and `picture_from`: a file under `public`, what it shows and whose it is. Use only pictures that the business may use.
- `correction` and `corrected_on`: what was wrong and the day it was put right. Both show in the story and on the Corrections page.

## Settings: `content/site.json`

- `address`: the site's own web address, such as `https://www.example.com`, once it has one.
- `topics`: a short name for the address and the name that readers see.
- `email`: the part before and the part after the @, apart, so that it isn't collected from here. Readers press a button to see it.
- `advert`: `null`, or `{"text": "", "link": "https://", "by": ""}`. It shows on every page, marked as an advert.

## Before it goes live

- This folder may be public. Never write a password, a key, a customer or anything private in it, in a draft either.
- `npm run build` checks every file first and stops with a sentence that says what to mend. So does the host.
- The Privacy page is a first version. The owner has it read before the site opens, and again when the site starts to collect anything, such as a sign-up.
