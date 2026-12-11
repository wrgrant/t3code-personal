// Personal fork: lets a desktop build take another bundle id and product name, so electron-builder
// names the app, its helpers and their bundle ids consistently (Electron finds its helpers by the
// product name, so renaming a finished bundle breaks it). build-personal-app.ts sets these for
// "T3 Personal.app"; upstream builds leave them unset and keep com.t3tools.t3code.
export function desktopBuildIdentityOverride(env: Readonly<Record<string, string | undefined>>): {
  appId?: string;
  productName?: string;
} {
  const appId = env.T3CODE_DESKTOP_APP_ID?.trim();
  const productName = env.T3CODE_DESKTOP_PRODUCT_NAME?.trim();
  return { ...(appId ? { appId } : {}), ...(productName ? { productName } : {}) };
}
