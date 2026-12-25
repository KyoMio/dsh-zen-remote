export const WORKSPACE_DIALOGS_CSS = `/* ---------- narrow-viewport official workspace & directory dialogs (< 768px) ---------- */

@media (max-width: 767px) {
  [class$="_millerRow"] {
    gap: 0;
  }
  [class$="_millerRow"] [class$="_divider"] {
    display: none;
  }
  [class$="_millerRow"] [class$="_column"] {
    min-width: 100%;
    flex: 0 0 100%;
    padding-right: 0;
  }
  [class$="_millerRow"] [class$="_column"]:empty {
    display: none;
  }

  [class$="_footerBar"] {
    padding: 12px 14px;
    gap: 8px;
  }
  [class$="_footerBar"] [class$="_footerGap"] {
    flex: 1 0 100%;
    height: 0;
  }
  [class$="_footerBar"] [class$="_footerGap"] + [class$="_footerAction"] {
    margin-left: auto;
  }

  [class$="_millerRow"] button[class*="_row "],
  [class$="_millerRow"] button[class$="_row"],
  [class$="_millerRow"] [class$="_rowSelected"] {
    min-height: 44px;
    height: auto;
    padding: 8px 10px;
  }
  [class$="_crumbBar"] [class$="_crumb"] {
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    padding: 0 4px;
  }
  [class$="_crumbBar"] [class$="_crumbEditZone"] {
    min-width: 44px;
    min-height: 44px;
    height: 44px;
  }
  [class$="_crumbBar"] [class$="_pathInput"] {
    width: 100%;
    min-height: 44px;
    height: 44px;
    font-size: 16px;
  }
  [class$="_footerBar"] [class$="_showHiddenToggle"],
  [class$="_footerBar"] [class$="_showHiddenToggleActive"] {
    min-height: 44px;
    padding: 0 6px;
  }
  [class$="_footerBar"] button {
    min-height: 44px;
  }
  [class$="_dialog"] [class$="_header"] {
    padding: 12px 14px 8px 16px;
  }
  [class$="_dialog"] [class$="_close"] {
    min-width: 44px;
    min-height: 44px;
  }
  [class$="_dialog"] [class$="_content"] {
    padding: 12px 14px;
  }
  [class$="_folderList"] [class$="_folderRow"],
  [class$="_folderList"] [class$="_addFolder"] {
    min-height: 44px;
    padding-left: 12px;
  }
  [class$="_folderList"] [class$="_folderRow"] button {
    min-width: 44px;
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  [class$="_nameInput"],
  [class$="_createInput"] {
    font-size: 16px;
  }
}
`
