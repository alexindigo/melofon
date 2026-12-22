const paths = {
  albums: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list: 'M3 5h.01M3 12h.01M3 19h.01M8 5h13M8 12h13M8 19h13',
  filter: 'M3 6h18M6 12h12M9 18h6',
  artists: 'M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 22a8 8 0 0 1 16 0',
  songs:
    'M9 18V5l11-3v13M9 18c0 1.7-1.6 3-3.5 3S2 20 2 19s1.6-3 3.5-3S9 17 9 18ZM20 15c0 1.7-1.6 3-3.5 3S13 17 13 16s1.6-3 3.5-3S20 14 20 15ZM9 9l11-3',
  genres: 'M3 12 12 3h8v8l-9 9a2 2 0 0 1-3 0l-5-5a2 2 0 0 1 0-3zM16 7h.01',
  folders:
    'M3 6h6l2 2h8a2 2 0 0 1 2 2v9H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1zM2 11h19',
  heart: 'M12 21 4 13C-2 7 6 0 12 7c6-7 14 0 8 6z',
  star: 'm12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z',
  playlist:
    'M3 6h13M3 11h11M3 16h7m9 1V5l3 2m-3 10a2.5 2 0 1 0-5 0 2.5 2 0 1 0 5 0',
  plus: 'M12 5v14M5 12h14',
  settings:
    'M9 3h6l.7 3 2 .9 2.7-1 2 3.3-2 2v2.6l2 2-2 3.3-2.7-1-2 .9-.7 3H9l-.7-3-2-.9-2.7 1-2-3.3 2-2V11l-2-2 2-3.3 2.7 1 2-.9zM9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  search: 'M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0m12 5 6 6',
  chevron: 'm6 9 6 6 6-6',
  back: 'm15 6-6 6 6 6',
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h3v14H7zM14 5h3v14h-3z',
  prev: 'M6 5v14M18 5 8 12l10 7z',
  next: 'M18 5v14M6 5l10 7-10 7z',
  shuffle:
    'M3 6h2c5 0 9 12 14 12h2m-3-3 3 3-3 3M3 18h2c5 0 9-12 14-12h2m-3-3 3 3-3 3',
  repeat:
    'M4 10V8a3 3 0 0 1 3-3h13m-3-3 3 3-3 3m3 6v2a3 3 0 0 1-3 3H4m3-3-3 3 3 3',
  repeatOne:
    'M4 10V8a3 3 0 0 1 3-3h13m-3-3 3 3-3 3m3 6v2a3 3 0 0 1-3 3H4m3-3-3 3 3 3m7-11-2 1.5m2-1.5v6',
  volume: 'M3 9h4l5-4v14l-5-4H3zm13-1a7 7 0 0 1 0 8m3-11a11 11 0 0 1 0 14',
  airplay:
    'M12 15l6 7H6zm-8 2a9 9 0 1 1 16 0M7 15a6 6 0 1 1 10 0M10 13a2 2 0 1 1 4 0',
  queue: 'M3 6h18M3 11h14M3 16h9m4-1v6l5-3z',
  close: 'm6 6 12 12M18 6 6 18',
  expand: 'M14 4h6v6m0-6-7 7M4 14v6h6m-6 0 7-7',
  collapse: 'M20 4l-7 7m0-6v6h6M4 20l7-7m0 6v-6H5',
  link: 'm10 14 4-4m-7 2-3 3a4 4 0 0 0 6 6l4-4m-4-10 4-4a4 4 0 0 1 6 6l-3 3',
  grip: 'M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
  menu: 'M4 6h16M4 12h16M4 18h16',
  signOut: 'M10 5H4v14h6m-2-7h13m-4-4 4 4-4 4',
  computer: 'M3 4h18v12H3zm9 12v4m-4 0h8',
  bookmark: 'M6 4h12v16l-6-4-6 4z',
  lyrics: 'M3 5h18v12H11l-4 4v-4H3zM7 9h10M7 13h7',
} as const;

export type IconName = keyof typeof paths;
const crystal = new URL('../../assets/logo_set_256.png', import.meta.url).href;

export function Crystal() {
  return <img class='crystal' src={crystal} width='256' height='256' alt='' />;
}

export function Icon(props: { name: IconName }) {
  return (
    <svg
      class={`icon icon-${props.name}`}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      stroke-width='1.7'
      stroke-linecap='round'
      stroke-linejoin='round'
      aria-hidden='true'
    >
      <path d={paths[props.name]} />
    </svg>
  );
}
