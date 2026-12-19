export function PlayingIndicator() {
  return (
    <span class='playing-indicator' role='img' aria-label='Playing'>
      <svg viewBox='0 0 18 18' aria-hidden='true' fill='currentColor'>
        <rect x='2' y='8' width='3' height='8' rx='1' />
        <rect x='7.5' y='2' width='3' height='14' rx='1' />
        <rect x='13' y='6' width='3' height='10' rx='1' />
      </svg>
    </span>
  );
}
