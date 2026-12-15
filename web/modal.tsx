import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

export function Modal({ close, children }: { close?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    const heading = dialog.querySelector('h2')!
    heading.id = 'dialog-title'
    heading.tabIndex = -1
    const field = dialog.querySelector(':is(input, textarea, label > select):enabled:not([hidden], [readonly], [type=datetime-local], details:not([open]) *)')
      ?? dialog.querySelector(':is(select, button):enabled:not(.close, details:not([open]) *)') ?? heading
    field.setAttribute('autofocus', '')
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} aria-labelledby="dialog-title" onCancel={e => { e.stopPropagation(); if (close) close(); else e.preventDefault() }}
    onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }} onClick={e => { if (e.target === e.currentTarget) close?.() }}>
    <div className="modal">
      <button className="close" aria-label="Close" disabled={!close} onClick={close}><X/></button>
      {children}
    </div>
  </dialog>
}
