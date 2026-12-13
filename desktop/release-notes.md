<!-- Template for the release the desktop workflow publishes. The workflow
     fills in the tag's version and, under "What's new", the annotated tag's
     message or else the feat/fix commit subjects since the last release. -->

## What's new

{{CHANGES}}

## Download

| Computer | File |
|---|---|
| Mac with Apple silicon (M1 or newer) | `Photobook-{{VERSION}}-mac-arm64.dmg` |
| Mac with an Intel processor | `Photobook-{{VERSION}}-mac-x64.dmg` |
| Mac with macOS 11 Big Sur, Apple silicon | `Photobook-{{VERSION}}-mac-legacy-arm64.dmg` |
| Mac with macOS 11 Big Sur, Intel processor | `Photobook-{{VERSION}}-mac-legacy-x64.dmg` |
| Windows 10 or 11 | `Photobook-{{VERSION}}-win-x64-setup.exe` |

The regular Mac downloads need macOS 12 Monterey or newer; the legacy ones run on macOS 11 and later but use an older, no longer updated version of the app's browser engine, so prefer the regular ones where they work.

If you already have Photobook, you may not need these files: when the app offers **Update**, it fetches just the new editor and restarts. Otherwise, install the new version over the old one. Your projects and settings are kept.

## First start

These builds are not signed, so the operating system asks you to confirm the first start.

**macOS.** Open the `.dmg` and drag Photobook into Applications. Open it once; macOS says it cannot check the app. Then go to **System Settings → Privacy & Security**, click **Open Anyway** next to the message about Photobook, and confirm with your password. After that the app opens normally. On macOS 11 Big Sur the same button is in **System Preferences → Security & Privacy → General**, or Control-click the app in Applications, choose **Open** and confirm.

**Windows.** Run the installer. If SmartScreen says "Windows protected your PC", click **More info**, then **Run anyway**.

The web version at https://rmhoppe.github.io/Photobook/ needs no installation.
