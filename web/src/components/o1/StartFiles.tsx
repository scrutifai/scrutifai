// The Start a team box's Files for the team (startFiles.ts): Add files, Add folder, or a drop anywhere on the box.
// The chosen files are listed with their size and a Remove button. Nothing is sent until Start team is pressed; a
// file that could not be sent then says why on its row, and the next press starts the team without it.
import { useEffect, useRef } from 'react'
import { t } from '../../i18n'
import { leftOutLine, type Picked } from '../../startFiles.ts'
import { formatSize } from '../../team'

interface Props {
  picked: Picked[]
  left: number // files over the most a team starts with, from the last choice
  over: boolean // files are being dragged over the box
  disabled: boolean // the team is starting
  onAdd: (items: { file: File }[]) => void
  onRemove: (path: string) => void
}

export function StartFiles({ picked, left, over, disabled, onAdd, onRemove }: Props) {
  const filePicker = useRef<HTMLInputElement>(null)
  const folderPicker = useRef<HTMLInputElement>(null)
  useEffect(() => folderPicker.current?.setAttribute('webkitdirectory', ''), []) // not in React's input props

  function chosen(input: HTMLInputElement) {
    const list = Array.from(input.files ?? [])
    input.value = ''
    onAdd(list.map((file) => ({ file }))) // a folder's files carry webkitRelativePath
  }
  const out = leftOutLine(left)

  return (
    <div className={`o1-files${over ? ' is-over' : ''}`} role="group" aria-label={t('Files for the team')}>
      <span className="o1-files-label">{t('Files for the team')}</span>
      <div className="o1-files-add">
        <button type="button" className="o1-btn o1-btn-secondary o1-btn-sm" disabled={disabled} onClick={() => filePicker.current?.click()}>
          {t('Add files')}
        </button>
        <button type="button" className="o1-btn o1-btn-secondary o1-btn-sm" disabled={disabled} onClick={() => folderPicker.current?.click()}>
          {t('Add folder')}
        </button>
        <span className="o1-caption">{over ? t('Drop files to give them to {name}', { name: 'Lead' }) : t('or drop them here')}</span>
      </div>
      {picked.length > 0 && (
        <ul className="o1-files-list">
          {picked.map((p) => (
            <li key={p.path} className={p.state === 'failed' ? 'is-failed' : undefined}>
              <span className="o1-files-name" title={p.name}>
                {p.name}
              </span>
              <span className="o1-files-size">{formatSize(p.size)}</span>
              <button type="button" className="o1-files-remove" disabled={disabled} aria-label={t('Remove {name}', { name: p.name })} onClick={() => onRemove(p.path)}>
                {t('Remove')}
              </button>
              {p.state === 'failed' && (
                <span className="o1-files-why error" role="alert">
                  {t('Not added: {why}', { why: t(p.why ?? 'it could not be sent') })}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {out && (
        <p className="o1-caption" role="status">
          {t(out.key, out.vars)}
        </p>
      )}
      {picked.length > 0 && <p className="o1-caption">{t("They are on the Lead's computer when it starts.")}</p>}
      <input ref={filePicker} type="file" multiple hidden onChange={(e) => chosen(e.target)} />
      <input ref={folderPicker} type="file" multiple hidden onChange={(e) => chosen(e.target)} />
    </div>
  )
}
