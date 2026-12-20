import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  fetchSurveyGeometry,
  formatDate,
  type PropellerSite,
  type PropellerSurveyGeometry,
} from '@/services/propellerService';

const imageryService = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer';
const COMPARE_LIMIT = 10;
// Do voo mais recente (escuro) ao mais antigo (claro), na paleta do painel.
const RAMP = [
  '#0a491f',
  '#056b28',
  '#0d8520',
  '#1da013',
  '#4fbf14',
  '#72d216',
  '#93dc4a',
  '#ace374',
  '#c3eb98',
  '#dbf3c1',
];
type Mode = 'single' | 'compare';
type Loaded = { id: string; captured: string; name: string; geometry: PropellerSurveyGeometry };

const toLatLngs = (geometry: NonNullable<PropellerSurveyGeometry['boundary']>) =>
  geometry.coordinates.map((polygon) => polygon.map((ring) => ring.map(([lon, lat]) => [lat, lon] as L.LatLngTuple)));

/**
 * Mapa de um site: contorno real de cada voo e pontos de controle (GCP), lidos dos
 * produtos vetoriais da Propeller. "Comparar" sobrepõe os últimos voos por data.
 */
export default function PropellerSurveyMap({
  site,
  surveyId,
  onSelectSurvey,
}: {
  site: PropellerSite;
  surveyId: string;
  onSelectSurvey: (id: string) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const onSelectRef = useRef(onSelectSurvey);
  const [ready, setReady] = useState(false);
  const [basemap, setBasemap] = useState<'map' | 'satellite'>('satellite');
  const [mode, setMode] = useState<Mode>('single');
  const [loaded, setLoaded] = useState<Loaded[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    onSelectRef.current = onSelectSurvey;
  }, [onSelectSurvey]);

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

  // Carrega a geometria do voo escolhido ou dos últimos voos (modo comparar).
  useEffect(() => {
    const targets =
      mode === 'single' ? site.history.filter((h) => h.id === surveyId) : site.history.slice(0, COMPARE_LIMIT);
    const controller = new AbortController();
    let active = true;
    Promise.resolve()
      .then(() => {
        if (!active) return [];
        setLoading(true);
        setError('');
        return Promise.allSettled(
          targets.map((survey) =>
            fetchSurveyGeometry(site.id, survey.id, controller.signal).then((geometry) => ({
              id: survey.id,
              captured: survey.captured,
              name: survey.name,
              geometry,
            })),
          ),
        );
      })
      .then((results) => {
        if (!active) return;
        const ok = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
        setLoaded(ok);
        if (results.length && !ok.length) setError('Não foi possível carregar a geometria dos voos agora.');
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [site.id, site.history, surveyId, mode]);

  // Desenha extensão do site, contornos e pontos de controle.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const group = L.featureGroup();
    if (site.bounds) {
      const { west, south, east, north } = site.bounds;
      L.rectangle(
        [
          [south, west],
          [north, east],
        ],
        { color: '#64748b', weight: 1, dashArray: '6 6', fill: false, interactive: false },
      ).addTo(group);
    }
    loaded.forEach((item, index) => {
      if (!item.geometry.boundary) return;
      const color = mode === 'single' ? '#72d216' : RAMP[Math.min(index, RAMP.length - 1)];
      const polygon = L.polygon(toLatLngs(item.geometry.boundary), {
        color,
        weight: mode === 'single' ? 3 : 2,
        fillColor: color,
        fillOpacity: mode === 'single' ? 0.15 : 0.22,
      }).bindTooltip(`${formatDate(item.captured)} · ${item.name}`, { sticky: true });
      if (mode === 'compare')
        polygon.on('click', () => {
          onSelectRef.current(item.id);
          setMode('single');
        });
      polygon.addTo(group);
    });
    if (mode === 'single') {
      for (const point of loaded[0]?.geometry.controlPoints ?? []) {
        L.circleMarker([point.lat, point.lon], {
          radius: 6,
          color: '#ffffff',
          weight: 2,
          fillColor: '#f59e0b',
          fillOpacity: 1,
        })
          .bindTooltip(
            `${point.name}${point.altitude != null ? ` · ${point.altitude.toLocaleString('pt-BR', { maximumFractionDigits: 2 })} m` : ''}`,
            { direction: 'top' },
          )
          .addTo(group);
      }
    }
    group.addTo(map);
    if (group.getLayers().length) map.fitBounds(group.getBounds(), { padding: [24, 24], maxZoom: 18 });
    return () => {
      group.remove();
    };
  }, [loaded, mode, ready, site.bounds]);

  const current = mode === 'single' ? loaded[0] : undefined;
  const note = loading
    ? 'Carregando geometria dos voos…'
    : error ||
      (current
        ? [
            current.geometry.boundary ? null : 'Contorno do voo não disponível neste levantamento.',
            // O arquivo existe mesmo sem GCP (vem vazio), por isso vale a contagem de pontos.
            current.geometry.controlPoints.length
              ? `${current.geometry.controlPoints.length} ponto(s) de controle/verificação.`
              : 'Este voo não tem pontos de controle (GCP).',
          ]
            .filter(Boolean)
            .join(' ')
        : mode === 'compare'
          ? `Contorno dos ${loaded.length} voos mais recentes. Clique numa área para abrir o voo.`
          : '');

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <div
          className="flex rounded-xl border border-brand-100 p-1 text-xs font-semibold"
          role="group"
          aria-label="Modo do mapa"
        >
          {(
            [
              ['single', 'Voo selecionado'],
              ['compare', `Comparar últimos ${Math.min(COMPARE_LIMIT, site.history.length)} voos`],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() => setMode(value)}
              className={`rounded-lg px-3 py-1.5 ${mode === value ? 'bg-brand-700 text-white' : 'text-surface-700 hover:bg-brand-50'}`}
            >
              {label}
            </button>
          ))}
        </div>
        <p className="text-xs text-surface-600" role="status">
          {note}
        </p>
      </div>
      <div className="relative mt-3">
        <div ref={element} className="h-[400px] w-full overflow-hidden rounded-2xl border border-brand-100" />
        <div className="absolute right-3 top-3 z-[400] flex rounded-xl bg-white p-1 text-xs font-semibold shadow">
          {(['satellite', 'map'] as const).map((value) => (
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
      </div>
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-xs text-surface-700">
        <li className="flex items-center gap-1.5">
          <span aria-hidden="true" className="inline-block h-0 w-5 border-t-2 border-dashed border-slate-500" />
          Extensão do site
        </li>
        {mode === 'single' ? (
          <>
            <li className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-3 w-3 rounded-sm border-2 border-[#72d216] bg-[#72d216]/20"
              />
              Área voada
            </li>
            <li className="flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-3 w-3 rounded-full border-2 border-white bg-amber-500 shadow"
              />
              Ponto de controle (GCP)
            </li>
          </>
        ) : (
          loaded.map((item, index) => (
            <li key={item.id}>
              <button
                type="button"
                className="flex items-center gap-1.5 hover:underline"
                onClick={() => {
                  onSelectSurvey(item.id);
                  setMode('single');
                }}
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 rounded-sm"
                  style={{ backgroundColor: RAMP[Math.min(index, RAMP.length - 1)] }}
                />
                {formatDate(item.captured)}
              </button>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
