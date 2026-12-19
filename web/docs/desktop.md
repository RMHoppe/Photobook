# Desktop App

Photobook is also available as a desktop app for macOS and Windows. It is the same editor as the browser version, with the same tools and the same `.photobook` project files. The difference is in how it handles files on your computer, which removes the permission prompts and re-linking steps the browser needs.

## Table of Contents

- [Downloading](#downloading)
- [Installing on macOS](#installing-on-macos)
- [Installing on Windows](#installing-on-windows)
- [What works differently](#what-works-differently)
- [Moving projects between the app and the browser](#moving-projects-between-the-app-and-the-browser)
- [Updates](#updates)

## Downloading

The newest version is on the [release page](https://github.com/RMHoppe/Photobook/releases/latest). Pick the file for your computer from **Assets**.

| Computer | File |
|---|---|
| Mac with Apple silicon (M1 or newer) | `…-mac-arm64.dmg` |
| Mac with an Intel processor | `…-mac-x64.dmg` |
| Windows 10 or 11 | `…-win-x64-setup.exe` |

## Installing on macOS

Download the `.dmg` for your Mac (`arm64` for Apple silicon, `x64` for Intel), open it and drag **Photobook** into **Applications**.

The app is not signed with an Apple developer certificate, so macOS blocks it the first time:

1. Open Photobook from Applications. macOS says it cannot verify the app. Click **Done** (or **Cancel**).
2. Open **System Settings → Privacy & Security**, scroll down to the message about Photobook and click **Open Anyway**.
3. Confirm with your password or Touch ID, then click **Open** in the dialog that follows.

You only need to do this once. After that, Photobook opens like any other app.

## Installing on Windows

Download the `setup.exe` and run it. Windows SmartScreen may warn that it does not recognise the app, because the installer is not signed. Click **More info**, then **Run anyway**. The installer asks where to install Photobook and adds shortcuts to the Start menu and the desktop.

## What works differently

- **Photos keep their place.** The app remembers each photo by its full location on your computer. Photos from an image folder, and photos you drag in from Finder or Explorer, come back after you close and reopen the app, without picking a folder again. Two photos with the same file name from different folders stay separate.
- **Projects open complete.** Opening a project, from **Open**, the **File** menu or by double-clicking a `.photobook` file, shows the book with all its photos as long as they are still where they were. The image folder you used with the project opens in the photo browser as well. Only photos that were moved or deleted are reported as missing, and you can re-link them as in the browser (see [Re-linking missing images](project.md#re-linking-missing-images)). The next **Save** stores their new location in the project.
- **Saving never asks for permission.** **Save**, **Save As…** and **Open** use your system's own file dialogs. With **Save changes to the project file automatically** on (click the save icon after the project's name), every change is written to the project file a couple of seconds later, and autosave never pauses. A project you open is written to only from your first **Save** on, so you can still close it without changes. Just before that first write the app copies the file to `<name>.photobook.bak`, which **File → Revert to Last Opened…** goes back to.
- **Exports use a Save dialog.** The print-ready PDF, the CEWE project and project packages are saved where you choose in a Save dialog, not in your Downloads folder.
- **Menus.** The **File** menu has Open, Save, Save As, Open Image Folder and Export, and the **Help** menu opens this documentation. Keyboard shortcuts are the same as in the browser.
- **Closing with unsaved changes.** If the book has changes that are not in a project file, the app asks before closing the window. The last state is still offered as **Restore session** on the start screen.

The app works offline, except for the toolbar icons, which load from the internet as in the browser version.

## Moving projects between the app and the browser

Project files work in both. A project saved by the desktop app names its photos by their full location. When you open it in the browser, the editor asks for the image folder as usual and finds the photos by their location inside that folder (or by file name). A project made in the browser opens in the app too. Open its image folder once and the app re-attaches it automatically from then on.

## Updates

A few seconds after it starts, the app checks GitHub for a newer release. Your projects and settings are kept whichever way you update. **Skip This Version** stops the reminder until the next release, and **Help → Check for Updates…** checks at any time. The check sends nothing but an ordinary request for the list of releases.

Most releases change only the editor, not the app around it. For those the app offers **Update**: it downloads the new editor (a few MB), checks that it is signed by the Photobook project, and uses it from the next start. **Restart Now** switches right away and asks first if the book has unsaved changes. If something is wrong with the new version, **Help → Go Back to Version …** returns to the version you installed.

When a release also changes the app itself, the app offers to open the release page instead. Download the new version there and install it over the old one. The app cannot replace itself, because it is not signed.
