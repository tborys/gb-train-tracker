import { useId } from 'react';
import { ART_HEIGHT, ART_WIDTH, operatorAccent, trainArt, trainArtShapes } from '@/lib/train-art';

/** The planned train, drawn at night: dark body, lit windows, a headlight. Nothing when the timetable names no stock. */
export default function TrainArt({ plannedClass, powerType, operator }: { plannedClass?: string; powerType?: string; operator: string }) {
  const id = useId().replace(/:/g, '');
  const art = trainArt(plannedClass, powerType);
  if (!art) return null;
  const accent = operatorAccent(operator);
  return (
    <figure className="train-art">
      <svg viewBox={`0 0 ${ART_WIDTH} ${ART_HEIGHT}`} role="img" aria-label={art.alt}>
        <defs>
          <linearGradient id={`${id}-fade`} x1="0" x2="1">
            <stop offset="0.7" stopColor="#fff" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </linearGradient>
          <mask id={`${id}-mask`}>
            <rect width={ART_WIDTH} height={ART_HEIGHT} fill={`url(#${id}-fade)`} />
          </mask>
          <linearGradient id={`${id}-lit`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#fff6d8" />
            <stop offset="1" stopColor="#f5c66b" />
          </linearGradient>
          <radialGradient id={`${id}-beam`}>
            <stop offset="0" stopColor="#fffbe8" stopOpacity="0.9" />
            <stop offset="1" stopColor="#fffbe8" stopOpacity="0" />
          </radialGradient>
        </defs>
        <g mask={`url(#${id}-mask)`}>
          {trainArtShapes(art.family).map((s, i) => {
            switch (s.part) {
              case 'rail':
                return <path key={i} d={s.d} stroke="#3e4a66" strokeWidth={1.5} />;
              case 'body':
                return <path key={i} d={s.d} fill="#0e1424" stroke="#8b98b4" strokeWidth={1.4} strokeLinejoin="round" />;
              case 'cab':
                return <path key={i} d={s.d} fill="#33405e" stroke="#8b98b4" strokeWidth={0.8} />;
              case 'door':
                return <path key={i} d={s.d} fill="none" stroke={accent} strokeWidth={1.4} />;
              case 'roof':
                return <path key={i} d={s.d} fill="none" stroke="#8b98b4" strokeWidth={1.3} strokeLinejoin="round" />;
              case 'underfloor':
                return <path key={i} d={s.d} fill="#05080f" stroke="#5c6a86" strokeWidth={0.8} />;
              case 'window':
                return <rect key={i} x={s.x} y={s.y} width={s.w} height={s.h} rx={1.5} fill={`url(#${id}-lit)`} />;
              case 'wheel':
                return <circle key={i} cx={s.cx} cy={s.cy} r={s.r} fill="#05080f" stroke="#6b7894" strokeWidth={1} />;
              case 'headlight':
                return (
                  <g key={i}>
                    <circle cx={s.cx} cy={s.cy} r={9} fill={`url(#${id}-beam)`} />
                    <circle cx={s.cx} cy={s.cy} r={1.8} fill="#fffbe8" />
                  </g>
                );
            }
          })}
        </g>
      </svg>
      <figcaption>{art.caption}</figcaption>
    </figure>
  );
}
