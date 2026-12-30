// The two halves move closer together on small screens, keeping the turbines and house in view.
export function Landscape() {
  return (
    <svg className="landscape" viewBox="0 0 1440 540" fill="none" aria-hidden="true">
      <defs>
        <g id="turbine" stroke="var(--structure)" strokeLinejoin="round">
          <path d="M-4 146 -1.5 0h3L4 146" fill="var(--wall)" />
          <path d="M0 2 3 146" strokeWidth="2" />
          {[0, 120, 240].map((angle) => (
            <path
              key={angle}
              transform={`rotate(${angle + 8})`}
              d="M-1 0Q-7-20-4-28L0-86Q3-86 2-23L1 0Z"
              fill="var(--wall)"
            />
          ))}
          <circle r="5" fill="var(--wall)" strokeWidth="2" />
        </g>
        <g id="poplar">
          <path fill="currentColor" d="M0 0C-20-1-12-52-8-74Q0-120 8-74C13-44 18 0 0 0" />
          <path stroke="var(--trunk)" strokeWidth="2" d="M0 14V-64M0-26l-7-16M0-15l7-16" />
        </g>
        <g id="oak">
          <path
            fill="currentColor"
            d="M0 0C-39 0-37-30-26-35C-29-48-14-59-5-57C12-68 25-50 23-39C42-29 34 0 0 0"
          />
          <path stroke="var(--trunk)" strokeWidth="2.5" d="M0 16V-38M0-12l-12-13M0-5l13-14" />
        </g>
        <path
          id="birds"
          d="M0 0q7-1 11 5 2-7 10-9m14-11q6 0 8 4 2-6 8-7M46 9q4 0 7 3 3-5 7-5"
          stroke="var(--ink)"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <path
          id="cloud"
          fill="var(--cloud)"
          d="M0 0q1-10 22-10 12-23 39-16 11-41 54-41 40 0 51 46 21-5 35 11 34 1 36 10Z"
        />
        <pattern id="meadow" width="76" height="54" patternUnits="userSpaceOnUse">
          <path stroke="var(--straw)" strokeWidth="2" d="m18 23-2-5m6 5 2-7m33 28 3-4" />
          <circle cx="49" cy="13" r="2" fill="var(--straw)" />
        </pattern>
      </defs>
      <g className="west">
        <use href="#cloud" transform="translate(-50 144) scale(.72)" />
        <use href="#cloud" transform="translate(203 195) scale(.44)" />
        <use className="birds" href="#birds" x="258" y="102" />
        <path fill="var(--ridge)" d="M0 206q36-14 171 40c187 43 149-66 366 30l207 56v100H0Z" />
        <path fill="var(--hill)" d="M0 277Q139 226 334 288T741 331V422H0Z" />
        <use href="#turbine" transform="translate(258 227) scale(.55)" />
        <use href="#turbine" transform="translate(137 161) scale(1.05)" />
        <path fill="var(--field)" d="M0 289q237-53 456 45l325 55v151H0Z" />
        <path fill="var(--pasture)" d="M0 343q242-78 459 12l337 43v47H0Z" />
        <path fill="var(--straw)" d="M0 295q181-52 410 37-212-62-410-6Z" />
        <g color="var(--tree)">
          <use href="#poplar" transform="translate(59 309) scale(.89)" />
          <use href="#poplar" transform="translate(84 306) scale(.6)" />
          <use href="#oak" transform="translate(201 324) scale(.66)" />
          <use href="#oak" transform="translate(232 330) scale(.94)" />
          <use href="#poplar" transform="translate(346 316) scale(.55)" />
          <use href="#poplar" transform="translate(363 319) scale(.36)" />
        </g>
        <path
          fill="var(--hedge)"
          d="M0 312q23-18 58-6 32-3 53 14 39-15 65 3 20-13 45 1l560 105v100H0Z"
        />
        <path fill="var(--field)" d="M0 397q246-121 566-9l300 39v113H0Z" />
        <g stroke="var(--straw)" strokeWidth="3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <path key={i} d={`M0 ${409 + i * 22}Q145 ${337 + i * 7} 313 341`} />
          ))}
        </g>
        <g color="var(--pine)">
          <use href="#oak" transform="translate(7 386) scale(1.4)" />
          <use href="#oak" transform="translate(57 389) scale(.8)" />
          <use href="#poplar" transform="translate(102 398) scale(1.14)" />
        </g>
        <path fill="var(--tree)" d="M0 368Q185 383 369 449l464-23v114H0Z" />
        <path fill="url(#meadow)" d="M0 368Q185 383 369 449v70H0Z" />
      </g>
      <g className="east">
        <circle cx="1198" cy="154" r="59" fill="var(--sun)" />
        <use href="#cloud" transform="translate(1243 163) scale(.53)" />
        <use href="#cloud" transform="translate(1010 212) scale(.75)" />
        <use className="birds" href="#birds" transform="translate(1108 121) scale(-.78 .78)" />
        <path
          fill="var(--ridge)"
          d="M580 363q257-48 327-77c137-80 139 43 310-35q151-87 223-58v294H702Z"
        />
        <path fill="var(--hill)" d="M559 372c337-20 440-138 627-96q139 21 254-39v210H540Z" />
        <path fill="var(--pasture)" d="M580 420c309-42 513-198 860-142v207H540Z" />
        <path fill="var(--straw)" d="M1440 269q-116-24-348 27 246-40 348-1Z" />
        <g color="var(--tree)">
          <use href="#oak" transform="translate(1198 320) scale(.68)" />
          <use href="#poplar" transform="translate(1224 318) scale(.92)" />
          <use href="#poplar" transform="translate(1245 319) scale(.62)" />
          <use href="#poplar" transform="translate(1390 309) scale(1.41)" />
          <use href="#poplar" transform="translate(1424 314) scale(.98)" />
        </g>
        <path
          fill="var(--hedge)"
          d="M354 505q607-179 816-183 32-31 66-10 35-28 75-13 86-25 129 6v171H716Z"
        />
        <g transform="translate(1235 239)">
          <path fill="var(--shade)" d="M91 21V-10h15v44M4 43h78v48H4Z" />
          <path fill="var(--wall)" d="M78 48l34-42 32 42v41H78Z" />
          <path fill="var(--roof)" d="M-6 50 30 3h84l36 47h-8L112 12 82 50Z" />
          <path fill="var(--trunk)" d="M-6 50h88L112 9l32 41h6L114 3 77 47H-5Z" />
          <g transform="matrix(1 0 -.72 1 34 11)" stroke="var(--panel-line)" strokeWidth="1.3">
            <rect width="58" height="29" fill="var(--panel)" />
            <path d="M14 0v29M29 0v29M44 0v29M0 14h58" />
          </g>
          <path
            fill="var(--window)"
            d="M17 60h15v20H17zm29 0h15v20H46zm56-21h16v15h-16zm-1 26h19v23h-19Z"
          />
          <path stroke="var(--wall)" strokeWidth="2" d="M110 39v16m-86 5v20m30-20v20" />
        </g>
        <use href="#oak" transform="translate(1387 323) scale(.72)" color="var(--pine)" />
        <path fill="var(--field)" d="M463 443q502-27 791-111 97-19 186-3v157H719Z" />
        <path
          fill="var(--straw)"
          d="M1343 326c46 5-56 20-9 25 104 13 61 36-39 68h-69c164-45 184-51 93-64-48-8 52-21 16-29Z"
        />
        <path fill="var(--tree)" d="M338 510q688-166 1102-115v145H720Z" />
        <path fill="url(#meadow)" d="M1073 387q194-26 367 8v114h-367Z" />
        <g color="var(--pine)">
          <use href="#poplar" transform="translate(1315 411) scale(.68)" />
          <use href="#oak" transform="translate(1415 401) scale(1.14)" />
        </g>
      </g>
      <path fill="var(--page)" d="M0 425Q701 579 1440 425V540H0Z" />
    </svg>
  )
}
