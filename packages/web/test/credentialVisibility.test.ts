import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Credential-visibility contract ─────────────────────────────────────────
// "Can I see what I am typing?" is a per-screen decision, and the app had made it
// nine different ways on nine different pages - masked here, plain text there, a
// reveal nowhere. That is how a mistyped password ends up as a support ticket, and
// how an authenticating PIN ends up readable over the counter. So one component
// owns the decision and this suite reads the sources to keep it that way:
//
//   * no surface masks a credential by hand any more - it goes through
//     PasswordField, which is the only file allowed to say type="password";
//   * what the component promises (masked until asked, a control that cannot
//     submit the form, an accessible name) is pinned, because those three are the
//     difference between a helpful toggle and a broken or unusable one;
//   * the fields that must STAY masked - a cashier's live PIN on an open shop
//     floor - are pinned too, so a well-meant "make it visible" sweep cannot
//     quietly expose an authentication code to the queue behind the till.

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC = path.resolve(here, '..', 'src');

function readSource(...parts: string[]): string {
  return fs.readFileSync(path.join(WEB_SRC, ...parts), 'utf8');
}

/** Every .tsx file the app compiles, so the "no hand-rolled mask" rule has teeth. */
function listTsxFiles(dir = '', acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(WEB_SRC, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) listTsxFiles(rel, acc);
    else if (entry.name.endsWith('.tsx')) acc.push(rel);
  }
  return acc;
}

const COMPONENT = 'components/PasswordField.tsx';

// Sign-in surfaces: an existing credential, so the browser should offer the saved one.
const AUTHENTICATING = ['pages/LoginPage.tsx', 'pages/PlatformLoginPage.tsx'];
// Creation surfaces: a new credential, so the browser must never reuse the old one.
const CREATING = [
  'pages/RegisterPage.tsx',
  'pages/ResetPasswordPage.tsx',
  'pages/AdminPortalPage.tsx',
  'pages/WebhooksPage.tsx',
  'pages/SettingsPage.tsx',
];

describe('PasswordField', () => {
  const source = readSource(COMPONENT);

  it('starts masked and only reveals on an explicit request', () => {
    expect(source).toContain('useState(false)');
    expect(source).toContain("type={visible ? 'text' : 'password'}");
  });

  it('cannot submit the surrounding form when clicked', () => {
    // A <button> inside a form defaults to type="submit": pressing the eye on the
    // Sign In page would have fired the sign-in with whatever was typed so far.
    const button = source.slice(source.indexOf('<button'));
    expect(button.slice(0, 200)).toContain('type="button"');
  });

  it('says what it does, in both states, for assistive technology', () => {
    expect(source).toContain('aria-label={visible ? hideLabel : showLabel}');
    expect(source).toContain("showLabel = 'Show password'");
    expect(source).toContain("hideLabel = 'Hide password'");
    // The icon itself is decoration next to that name.
    expect(source).toContain('aria-hidden="true"');
  });

  it('leaves the caret in the field while the user checks their typing', () => {
    expect(source).toContain('onMouseDown={(e) => e.preventDefault()}');
  });

  it('keeps the control out of the way of right-to-left locales', () => {
    // Logical inset and logical padding, so the button follows the writing
    // direction instead of being glued to the physical right edge. The reserve is
    // wider than the control, so the last character typed never slides under it,
    // and the input fills the box the control is anchored to.
    expect(source).toContain('end-0');
    expect(source).toContain("'w-full pe-11'");
  });
});

describe('every credential field in the app', () => {
  it('is masked by the shared component and never by hand', () => {
    const offenders = listTsxFiles()
      .filter((f) => f !== COMPONENT)
      .filter((f) => /type=["']password["']/.test(readSource(f)));
    expect(offenders, `hand-rolled password inputs in: ${offenders.join(', ')}`).toEqual([]);
  });

  it('goes through the component on every surface that asks for a secret', () => {
    for (const file of [...AUTHENTICATING, ...CREATING, 'pages/ChannelsPage.tsx', 'pages/DeliveryPage.tsx', 'pages/RegistersPage.tsx']) {
      expect(readSource(file), `${file} should use PasswordField`).toContain("from '../components/PasswordField'");
    }
  });

  it('tells the password manager which kind of credential it is looking at', () => {
    // Without current-password / new-password, browsers either refuse to offer the
    // saved credential or overwrite it - the other half of "did I type it right".
    for (const file of AUTHENTICATING) {
      expect(readSource(file), `${file} signs in`).toContain('autoComplete="current-password"');
    }
    for (const file of CREATING) {
      expect(readSource(file), `${file} creates a secret`).toContain('autoComplete="new-password"');
    }
  });

  it('reaches the field when a screen reader or a click names the label', () => {
    // An unassociated <label> leaves the input named only by its placeholder,
    // which is the difference between "Password" and "Min. 8 characters" being
    // announced - and it is what makes the reveal button's neighbours readable.
    const LABELED = [
      'pages/LoginPage.tsx',
      'pages/PlatformLoginPage.tsx',
      'pages/RegisterPage.tsx',
      'pages/ResetPasswordPage.tsx',
      'pages/RegistersPage.tsx',
    ];
    for (const file of LABELED) {
      const source = readSource(file);
      // A composite field takes id + label as props and renders the <label> itself,
      // so the pairing exists without appearing as a literal htmlFor in the page.
      const selfLabelled = new Set(
        [...source.matchAll(/<PhoneInput[\s\S]{0,240}?id="([a-z0-9-]+)"/gi)].map((m) => m[1]),
      );
      if (selfLabelled.size) expect(readSource('components/PhoneInput.tsx')).toContain('htmlFor={id}');
      for (const [, id] of source.matchAll(/\bid="([a-z0-9-]+)"/gi)) {
        if (selfLabelled.has(id)) continue;
        expect(source, `${file}: label for="${id}" is missing`).toContain(`htmlFor="${id}"`);
      }
    }
  });

  it('still hides a cashier PIN that only authenticates, on an open shop floor', () => {
    const registers = readSource('pages/RegistersPage.tsx');
    // Unlock field and "Current PIN" - both are live authentication codes.
    expect((registers.match(/revealable=\{false\}/g) || []).length).toBe(2);
    // New PIN and Confirm PIN are being created, so they do get the toggle, under
    // wording that matches what is being typed.
    expect((registers.match(/showLabel="Show PIN"/g) || []).length).toBe(2);
    // And the POS lock screen, the one surface a customer can walk up to, must not
    // gain a reveal affordance at all.
    const lockScreen = readSource('components/RegisterLockScreen.tsx');
    expect(lockScreen).not.toContain('PasswordField');
    expect(lockScreen).not.toMatch(/Show (PIN|password)/);
  });
});
