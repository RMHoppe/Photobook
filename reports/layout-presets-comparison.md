# Layout presets vs. other photobook software

*2026-10-09. Compares the built-in page layouts (`web/layout-presets.ts`) and
auto-layout (`auto_layout.rs`) with popular photobook editors and with apps
that build a book from photos automatically.*

Vendors don't publish complete layout lists or how their assistants work. The
sources are help pages, reviews and some older articles (some from 2010–2018),
so treat the vendor details as indicative.

## Summary

On layout variety we are roughly level with the established editors, and our
cropping and photo-fitting is ahead of most auto-generation apps. The biggest
gap is **layouts that span the whole two-page spread**, followed by **text in
layouts** and **applying a style during auto-layout**.

## Our layouts (at the time of writing)

| Style | Count | Range |
|---|---|---|
| Grid | 38 | 1–9 photos: columns, rows, large photo + smaller ones, staggered, mosaic, pinwheel, contact sheet |
| Editorial | 16 | 1–4 photos with wide, asymmetric white space |
| Framed | 8 | Photos with a white mat and a fine outline (classic album) |
| Collage | 10 | Tilted instant prints and snapshots, scattered differently on every drop |

The browser filters by style and photos per page. Users can save their own
layouts and import or export them.

## Compared with the editors

| | Them | Us |
|---|---|---|
| **Number of layouts** | Blurb: "over 125 per trim size". Motif: 1–9 photos per page, "100s of layouts". Shutterfly: up to 23 photos on one page. | 72, up to 9 per page. Enough variety, but nothing dense for yearbook-style pages (12–16 photos). |
| **Filters** | Artifact Uprising filters by number of photos, **full or partial bleed**, and **whether the layout has text**. Lightroom groups by photo count plus themed sets (Portfolio, Travel, Wedding) and Favorites. | Style and photo count. **No bleed filter, no text, no favourites.** |
| **Two-page layouts** | Shutterfly offers spread layouts. Common advice: a 60/40 split across both pages, keeping faces out of the fold. | **Missing.** The "whole page" mode only covers single-page spreads (front/back cover). A panorama across the fold, or one large photo across both pages with smaller ones beside it, can't be a layout. |
| **Text** | CEWE, Apple Photos themes and Artifact Uprising have layouts with caption or title boxes. | No text in any layout. |
| **Themes** | Saal "design lines", Apple themes and Pixum styles bundle the arrangement with a background, borders, **shadows** and decorations. | Background colour per page and borders only. **No drop shadow** (what makes Mixbook's Polaroid look convincing). |
| **Collage** | The established services don't ship tilted Polaroid layouts; people use Canva or Picsart. Design advice: tilt only **±2–6°**, and add something straight to anchor the page. | Ahead, as far as found. But our tilt reaches 7–8° and every photo is tilted. |
| **Swapping layouts** | Storio shuffles layouts directly in the book. Saal's auto-layout re-fits a page when photos are added or removed. Artifact Uprising previews a layout on hover. | Preview while dragging; re-flow by dropping photos on a spread thumbnail. **No "next layout for these photos" button.** |

## Compared with the auto-generation apps

**Where we are on par or ahead**

- **Events from capture time.** We split photos into events by adaptive time
  gaps. Google and CEWE also build chapters, but neither documents how.
- **Fitting layouts to photo shapes.** Generated layouts compete with library
  layouts, sized to each photo's aspect ratio, similar to Popsa's "matches
  each image to a template".
- **Face- and subject-aware cropping.** Matches Popsa's main selling point
  ("everyone fully in shot"), and like Popsa it runs on the device.
- **Fast first draft.** CEWE's assistant laid out 87 photos on 42 pages in
  about a minute, with six photos needing manual fixes. Same "assistant
  drafts, you fix" workflow as ours.

**Where we are behind**

1. **Choosing photos.** Google, Popsa and posterXXL drop duplicates and blurry
   shots and pick the best ones. We place every photo given. Near-duplicate
   and blur detection would fit into the existing analysis worker.
2. **Chapters by place and person.** Google groups by location and faces;
   CEWE balances how often each person appears. We already read GPS in
   `web/exif.ts`, but auto-layout only uses capture time.
3. **Style in auto-layout.** Pixum's and Saal's assistants apply a style
   (borders, background, shadow) while laying out. Ours only uses plain grid
   layouts, so an auto-built book can't come out "framed" or "editorial".
4. **Giving the best photos more space.** Research on automatic layout (Wang
   et al.; Sandhaus/Boll at OFFIS, who worked with CEWE) lists making
   preferred photos bigger, keeping density consistent, and **varying layouts
   between neighbouring pages**. We pick each page's best layout
   independently, so neighbouring pages can repeat the same one.
5. **Page-count control.** Pixum suggests a page count from the number of
   photos and lets you adjust it via photos per page. Worth checking that our
   dialog makes this equally clear.

## Recommendations, in priority order

1. **Two-page spread layouts**, including a panorama and a 60/40 hero that
   keeps faces off the fold. Biggest gap in both the browser and auto-layout.
2. **Style choice in the auto-layout dialog** (plain / framed / editorial),
   applying that style's recipe to every generated page, plus variety between
   neighbouring pages.
3. **Library improvements:** a bleed variant of each grid layout with a
   filter for it, favourites, and a "next layout" button.
4. **Collage fixes:** tilt limited to about ±5°, one straight photo in the
   larger collages, and an optional soft drop shadow (a new frame property,
   needed in both the canvas and the PDF export).
5. **Text boxes in layouts**, as a recipe step that places a text element.
6. **Auto-layout extras:** duplicate and blur culling, chapters by location.

## Sources

- [heise: Fotobuch-Anbieter im Vergleich](https://www.heise.de/download/specials/Die-besten-Fotobuch-Anbieter-im-Vergleich-6130953)
- [PC-WELT: CEWE Fotobuch](https://www.pcwelt.de/article/1159156/cewe-fotobuch-erinnerungen-zum-blaettern.html)
- [pctipp: Für edle Momente (CEWE assistant test)](https://www.pctipp.ch/themen/tests/fuer-edle-momente)
- [GIGA: Fotobuch mit KI erstellen](https://www.giga.de/tech/fotobuch-mit-ki-erstellen-das-sind-eure-moeglichkeiten--01K80FHE76A133S549D1RFNJJG)
- [Tom's Guide: Blurb review](https://tomsguide.com/cameras-photography/blurb-review)
- [Blurb: blog book](https://blurb.co.uk/blog-book)
- [Adobe Community: Lightroom Book auto layout](https://community.adobe.com/t5/lightroom-classic-discussions/lightroom-classic-book-module-auto-layout-preset/m-p/11078299)
- [ExpertPhotography: Lightroom Book module](https://www.expertphotography.com/lightroom-book-module)
- [Artifact Uprising: Changing Page Layouts](https://help.artifactuprising.com/hc/en-us/articles/360000322651-Changing-Page-Layouts)
- [Shutterfly: Photo book layout ideas](https://www.shutterfly.com/ideas/photo-book-layout-ideas-creative-ways-to-design-every-page/)
- [Shutterfly: Customize a photo book](https://www.shutterfly.com/ideas/how-to-customize-a-photo-book-every-option-explained/)
- [Shutterfly: Make My Book FAQ](https://support.shutterfly.com/s/article/make-my-book-guidance-and-faqs)
- [PCWorld: Mixbook review](https://www.pcworld.idg.com.au/article/650815/mixbook-photo-book-review-great-online-editor-stunning-photo-prints/)
- [Tom's Guide: Mixbook vs Shutterfly](https://www.tomsguide.com/us/mixbook-vs-shutterfly,review-5448.html)
- [Storio: Autofill Smart Assistant](https://service.storiogroup.com/hc/en-gb/articles/50195363319057-How-does-the-Autofill-Smart-Assistant-work)
- [Storio: shuffle layouts](https://service.storiogroup.com/hc/en-gb/articles/49715498762129-How-to-view-all-pages-and-shuffle-layouts)
- [Saal Digital: Design modes](https://www.saal-digital.com/help-center/online-designer/design-modes-for-photo-books/)
- [Saal Digital: Layouts (app)](https://www.saal-digital.com/help-center/mobile-app/layouts/)
- [Saal Digital: One Minute Photo Book](https://www.saal-digital.com/photo-book/one-minute-photo-book/)
- [id.nl: Pixum Fotoboek 4.6](https://id.nl/huis-en-entertainment/computer-en-gaming/software/pixum-fotoboek-4-6-21864)
- [basic thinking: Fotobuch erstellen](https://www.basicthinking.de/blog/2026/09/13/fotobuch-erstellen/)
- [Apple Photos: arrange photos on a book page](https://help.apple.com/photos/mac/1.0/en.lproj/pht337d0a03.html)
- [Apple Community: book themes](https://discussions.apple.com/docs/DOC-10332)
- [Apple Community: printing options](https://discussions.apple.com/docs/DOC-13272)
- [TechRadar: Google Photos auto book](https://www.techradar.com/news/google-photos-can-now-automatically-design-a-physical-photo-book-for-you)
- [Everpresent: Google Photo Books review](https://everpresent.com/google-photo-books-review/)
- [Android Police: Google Photos book layouts](https://www.androidpolice.com/2018/10/31/google-photos-now-lets-customize-photo-book-layouts/)
- [Google Photos × Popsa](https://google.ca/photos/works-with/popsa)
- [Popsa features](https://popsa.com/features)
- [Popsa 2017](https://popsa.com/perspectives/embarking-on-the-popsa-journey-2017/)
- [Chatbooks: layouts](https://help.chatbooks.com/en/articles/12391329-can-i-request-specific-photo-arrangements-or-layouts)
- [Tom's Guide: Chatbooks](https://www.tomsguide.com/us/chatbooks-features,review-3966.html)
- [Mixtiles: best photo book layouts](https://mixtiles.com/blog/photo-books/best-photo-book-layouts)
- [Mixtiles: layout ideas](https://pwa.mixtiles.com/blog/photo-books/photo-book-layout-ideas)
- [getitscrapped: tilted band](https://getitscrapped.com/2015/08/how-to-make-easy-scrapbook-pages-mount-your-photos-in-a-tilted-band/)
- [OFFIS: Aesthetic Principles for Automatic Photo Book Layout](https://www.offis.de/en/offis/publication/employing-aesthetic-principles-for-automatic-photo-book-layout-1.html)
- [SPIE: Automatic digital photo book making system](https://ebooks.spiedigitallibrary.org/conference-proceedings-of-spie/7540/75400R/Automatic-digital-photo-book-making-system/10.1117/12.838959.full)
- [Purdue: Aesthetics of photobooks](https://docs.lib.purdue.edu/dissertations/AAI10161676)
