import { PETALS, STAR } from './avalonMark.js';

// The lotus. The outline keeps its thin petal lines visible at small sizes.
export default function LogoMark({ size = 32 }) {
  const strokeWidth = size < 40 ? 14 : 6;
  return (
    <svg
      width={size}
      height={size * 0.74}
      viewBox="0 3.5 32 25"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      style={{ flexShrink: 0, color: 'var(--text-primary)' }}
    >
      <g transform="translate(0.6 4.4) scale(0.031)">
        <path fill="currentColor" stroke="currentColor" strokeWidth={strokeWidth} fillRule="evenodd" d={PETALS}/>
        <path fill="#F4B018" stroke="#F4B018" strokeWidth={strokeWidth} d={STAR}/>
      </g>
    </svg>
  );
}
