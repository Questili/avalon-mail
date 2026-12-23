import { PETALS, STAR } from './avalonMark.js';

// The outline keeps the thin petal lines visible at sidebar size.
export default function LogoMark({ size = 32 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect width="32" height="32" rx="7" fill="#2A1810"/>
      <g transform="translate(2.5 6.05) scale(0.027)">
        <path fill="#F3E3CC" stroke="#F3E3CC" strokeWidth={size < 40 ? 16 : 6} fillRule="evenodd" d={PETALS}/>
        <path fill="#FF8A2A" stroke="#FF8A2A" strokeWidth={size < 40 ? 16 : 6} d={STAR}/>
      </g>
    </svg>
  );
}
