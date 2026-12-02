import { useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import clsx from 'clsx';

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  /**
   * Set to false for a secret that is typed to *authenticate* in front of other
   * people (a cashier's PIN on a shared till). Those stay masked; see the note on
   * `PasswordField`. Defaults to true, which is what every password form wants.
   */
  revealable?: boolean;
  /** Accessible name while hidden. English on purpose, like the pages themselves. */
  showLabel?: string;
  /** Accessible name while revealed. */
  hideLabel?: string;
  /** Classes for the positioning wrapper, when the caller styles the grid around it. */
  wrapperClassName?: string;
}

/**
 * A password field the user can actually read what they typed in.
 *
 * Masking a credential is the wrong default for the one moment people are most
 * likely to get it wrong: typing it. A mistyped password costs a rejected sign-in
 * that the login rate limiter then throttles further attempts through, and the
 * dots give the typist no way to notice. So the mask stays on - nothing is
 * revealed before you ask - but an in-field toggle lets the person check their own
 * keystrokes, then hide them again with the same click.
 *
 * `revealable={false}` is the deliberate exception. A PIN entered on a register a
 * queue of customers stands behind is a different threat model: there, glancing at
 * the screen is an attack, so the toggle is withheld and the field renders exactly
 * as it used to.
 */
export default function PasswordField({
  revealable = true,
  showLabel = 'Show password',
  hideLabel = 'Hide password',
  className,
  wrapperClassName,
  ...inputProps
}: Props) {
  const [visible, setVisible] = useState(false);

  // `type` is derived, never passed in: the field is masked until asked otherwise.
  // A revealed field also takes the full width of its wrapper, because the toggle is
  // anchored to the wrapper's inline-end edge: an input that stayed at its intrinsic
  // width would leave the eye hanging outside its own border.
  const input = (
    <input
      {...inputProps}
      type={visible ? 'text' : 'password'}
      className={clsx(className, revealable && 'w-full pe-11')}
    />
  );

  if (!revealable) return input;

  return (
    <div className={clsx('relative', wrapperClassName)}>
      {input}
      <button
        type="button"
        // Mousedown is swallowed so pressing the eye cannot steal the caret out of
        // the field: people reach for this mid-typing, and the cursor should stay
        // where they left it so they can carry on entering the rest of the secret.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? hideLabel : showLabel}
        title={visible ? hideLabel : showLabel}
        // Inset-inline-end + the input's reserved `pe-11` follow the document
        // direction, so the control sits on the correct side in Arabic, Hebrew and
        // Persian too, with room left between it and the last character typed.
        className="absolute inset-y-0 end-0 flex items-center pe-3 ps-2 text-gray-400 transition hover:text-gray-600 focus:outline-none focus-visible:text-gray-700 disabled:opacity-40"
        disabled={inputProps.disabled}
      >
        {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </div>
  );
}
