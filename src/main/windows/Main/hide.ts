import { app, BrowserWindow, dialog, Menu, nativeImage, Tray } from 'electron';
import { PLATFORM } from '@shared/constants/main';
import { getAppIcon } from '@main/factories/windows/create';

const APP_NAME = 'Headless Browser Remote Controller';

let tray: Tray | undefined;
let isAsking = false;

export const showMainWindow = (window: BrowserWindow) => {
  if (window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
};

// A hidden window has no taskbar button, so without this icon the user could not get back to it
const createTray = (window: BrowserWindow) => {
  // The macOS menu bar does not scale the icon down
  const icon = nativeImage.createFromPath(getAppIcon());
  tray = new Tray(PLATFORM.IS_MAC ? icon.resize({ height: 18 }) : icon);
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open', click: () => showMainWindow(window) },
      { label: 'Quit', click: () => app.quit() },
    ])
  );
  tray.on('click', () => showMainWindow(window));
};

export const askQuitOrHide = async (window: BrowserWindow) => {
  if (isAsking) return;
  isAsking = true;
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      title: APP_NAME,
      message: 'Quit or hide the app?',
      detail: 'Quit closes all instances. Hide keeps them running, and the app stays in the system tray.',
      buttons: ['Quit', 'Hide', 'Cancel'],
      defaultId: 1,
      cancelId: 2,
      noLink: true,
    });
    if (response === 0) {
      app.quit();
    } else if (response === 1) {
      if (!tray) createTray(window);
      window.hide();
    }
  } finally {
    isAsking = false;
  }
};
