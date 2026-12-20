import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { formatDate, STATUS_COLORS, STATUS_LABELS, type PropellerSite } from '@/services/propellerService';

const imageryService = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer';
type Basemap = 'map' | 'satellite';

// Ficha do site no clique: montada com textContent (nomes vêm da Propeller).
function sitePopup(site: PropellerSite) {
  const popup = document.createElement('div');
  const lines = [
    site.name,
    STATUS_LABELS[site.status],
    site.lastCaptured
      ? `Último voo: ${formatDate(site.lastCaptured)} (${site.daysSinceLast} dias)`
      : 'Nenhum levantamento',
    `${site.surveys} levantamento(s)`,
  ];
  lines.forEach((text, index) => {
    const line = document.createElement('p');
    line.textContent = text;
    if (index === 0) line.style.fontWeight = '600';
    popup.append(line);
  });
  return popup;
}

/** Área de cada site (retângulo da extensão geográfica), colorida pelo status de atualização. */
export default function PropellerSitesMap({
  sites,
  selectedId,
  onSelect,
}: {
  sites: PropellerSite[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layersRef = useRef(new Map<string, L.Rectangle>());
  const onSelectRef = useRef(onSelect);
  const [ready, setReady] = useState(false);
  const [basemap, setBasemap] = useState<Basemap>('map');

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    if (!element.current) return;
    const map = L.map(element.current, { zoomControl: false, zoomSnap: 0.5 }).setView([-21.5, -47.5], 6);
    map.attributionControl.setPrefix(false);
    L.control.zoom({ zoomInTitle: 'Aproximar', zoomOutTitle: 'Afastar' }).addTo(map);
    L.control.scale({ imperial: false, maxWidth: 140 }).addTo(map);
    mapRef.current = map;
    const resize = new ResizeObserver(() => map.invalidateSize());
    resize.observe(element.current);
    setReady(true);
    return () => {
      resize.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!ready || !mapRef.current) return;
    const layer = L.tileLayer(
      basemap === 'map' ? 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' : `${imageryService}/tile/{z}/{y}/{x}`,
      {
        maxZoom: 19,
        referrerPolicy: 'strict-origin-when-cross-origin',
        attribution:
          basemap === 'map'
            ? '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
            : 'Imagens: <a href="https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9">Esri</a>, Vantor, Earthstar Geographics e GIS User Community',
      },
    ).addTo(mapRef.current);
    return () => {
      layer.remove();
    };
  }, [basemap, ready]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const group = L.featureGroup();
    const layers = new Map<string, L.Rectangle>();
    // Sites sem dados por baixo, atrasados por cima: o que exige ação fica visível.
    const order = { empty: 0, single: 1, inactive: 2, ok: 3, attention: 4, late: 5 };
    for (const site of [...sites].sort((a, b) => order[a.status] - order[b.status])) {
      if (!site.bounds) continue;
      const { west, south, east, north } = site.bounds;
      const color = STATUS_COLORS[site.status];
      const rect = L.rectangle(
        [
          [south, west],
          [north, east],
        ],
        { color, weight: 2, fillColor: color, fillOpacity: site.status === 'empty' ? 0.08 : 0.25 },
      )
        .bindTooltip(site.name, { sticky: true })
        .bindPopup(() => sitePopup(site))
        .on('click', () => onSelectRef.current(site.id));
      rect.addTo(group);
      layers.set(site.id, rect);
    }
    group.addTo(map);
    layersRef.current = layers;
    if (group.getLayers().length) map.fitBounds(group.getBounds(), { padding: [24, 24], maxZoom: 13 });
    return () => {
      group.remove();
    };
  }, [sites, ready]);

  useEffect(() => {
    const map = mapRef.current;
    const rect = selectedId ? layersRef.current.get(selectedId) : undefined;
    if (!map || !rect) return;
    map.fitBounds(rect.getBounds(), { padding: [40, 40], maxZoom: 15 });
    rect.openPopup();
  }, [selectedId]);

  return (
    <div className="relative">
      <div ref={element} className="h-[420px] w-full overflow-hidden rounded-2xl border border-brand-100" />
      <div className="absolute right-3 top-3 z-[400] flex rounded-xl bg-white p-1 text-xs font-semibold shadow">
        {(['map', 'satellite'] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={basemap === value}
            onClick={() => setBasemap(value)}
            className={`rounded-lg px-3 py-1.5 ${basemap === value ? 'bg-brand-700 text-white' : 'text-surface-700 hover:bg-brand-50'}`}
          >
            {value === 'map' ? 'Mapa' : 'Satélite'}
          </button>
        ))}
      </div>
      <ul className="mt-3 flex flex-wrap gap-4 text-xs text-surface-700">
        {(Object.keys(STATUS_LABELS) as (keyof typeof STATUS_LABELS)[]).map((status) => (
          <li key={status} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-block h-3 w-3 rounded-sm border"
              style={{ backgroundColor: `${STATUS_COLORS[status]}55`, borderColor: STATUS_COLORS[status] }}
            />
            {STATUS_LABELS[status]}
          </li>
        ))}
      </ul>
    </div>
  );
}
