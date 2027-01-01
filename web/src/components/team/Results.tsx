// The team's results, apart from the working files: the files the Lead delivered (each with its note), or the files in
// the team's final folder when it delivered none. Pictures show a small thumbnail the server made, loaded lazily; a
// big picture is never loaded into the page. Each file is a signed link the browser downloads (checked first, so an
// error shows here instead of being saved as a file), and once the team has stopped every result downloads as one zip.
// On the person's own PC the zip's place has Open folder: the results are put in a normal folder of the PC.
import { memo } from 'react'
import { t } from '../../i18n'
import { formatSize, type TeamResults } from '../../team'
import { DownloadButton, FolderButton, Icon, Spinner } from './AllFiles'
import type { TeamSource } from './source'

function Results({ results, source, compact = false }: { results: TeamResults | null; source: TeamSource; compact?: boolean }) {
  const Head = compact ? 'h3' : 'h2'
  return (
    <section className={`team-results${compact ? ' is-compact' : ''}`} aria-label={t('Results')}>
      <div className="team-results-head">
        <Head>{t('Results')}</Head>
        {results?.zip_url && (
          <FolderButton source={source} scope="results" label={t('Open folder')} text>
            <DownloadButton url={results.zip_url} label={t('Download all results')} text={t('Download all results')} />
          </FolderButton>
        )}
      </div>
      {!results ? (
        <p className="team-empty">{t('Loading…')}</p>
      ) : results.saving ? (
        <p className="team-saving">
          <Spinner /> {t("Saving each computer's files…")}
        </p>
      ) : results.files.length === 0 ? (
        <p className="team-empty">{t('No results yet. The Lead marks the finished files when the work is done.')}</p>
      ) : (
        <>
          {!results.delivered && <p className="team-results-sub">{t("Files in the team's final folder")}</p>}
          <ul className="team-results-list">
            {results.files.map((f) => (
              <li key={`${f.label}:${f.path}`} className="team-result">
                <div className="team-result-thumb">
                  {f.thumb_url ? <img src={f.thumb_url} alt="" loading="lazy" decoding="async" /> : Icon.file}
                </div>
                <div className="team-result-body">
                  <strong title={f.path}>{f.name}</strong>
                  {f.note && <p>{f.note}</p>}
                  <small>
                    {f.label}
                    {f.size !== null && ` · ${formatSize(f.size)}`}
                  </small>
                </div>
                {f.url ? (
                  <DownloadButton url={f.url} label={t('Download {name}', { name: f.name })} />
                ) : (
                  <span className="team-file-note is-bad">{t('Not saved')}</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

export default memo(Results)
