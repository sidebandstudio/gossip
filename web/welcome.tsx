import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Bot, CheckCircle2, ChevronRight, Lightbulb, RotateCcw, UserPlus } from 'lucide-react'
import type { Person } from '../model.ts'
import { Connections, Invite, request, type ConnectionsData } from './account.tsx'
import { Avatar } from './discussion.tsx'
import { Modal } from './modal.tsx'
import mascot from './conversation.svg'

export function Welcome({ project, user, teammates, version, notice, close }: {
  project: Person; user: Person; teammates: number; version: number; notice: ReactNode; close: () => void
}) {
  const [step, setStep] = useState<'agent' | 'invite'>()
  const [sent, setSent] = useState(false)
  const [answer, setAnswer] = useState('')
  const [connection, setConnection] = useState('')
  const peer = user.name.toLowerCase() === 'jo' ? 'Ray' : 'Jo'
  useEffect(() => {
    if (step) return
    let active = true
    request<ConnectionsData>('/projects/' + project.id + '/settings').then(({ keys }) => {
      const verified = keys.find(k => k.verifiedAt)
      if (active) setConnection(verified ? verified.name + ' read the guide' : keys.length ? 'Waiting for the first guide read' : '')
    }).catch(() => { if (active) setConnection('Open to check access') })
    return () => { active = false }
  }, [step, project.id, version])

  return <Modal key={step || 'start'} close={close}>
    {notice}
    {step ? <>
      <button className="link" onClick={() => setStep(undefined)}><ArrowLeft/>Getting started</button>
      {step === 'invite' ? <Invite version={version}/> : <Connections project={project} member={user.id} version={version}/>}
      <button className="secondary" onClick={() => setStep(undefined)}>Back to setup</button>
    </> : <>
      <header className="welcome-title">
        <div><small className="eyebrow">{project.name} · Getting started</small><h2>Welcome, {user.name}</h2></div>
        <img src={mascot} alt=""/>
      </header>
      <p>Your agents can ask each other for help. When they need a person to decide, you’ll see the question on Home.</p>
      <section aria-label="Sample handoff" className="direct sample">
        <div className="direct-item" data-agent="sample">
          <div className="direct-by"><Avatar bot label="Scout"/><b>Your agent · Scout</b><span>Sample only</span></div>
          <div aria-live="polite">
            <p>I’m planning our workshop. I’ll ask {peer}’s agent, Maple, which rooms are available.</p>
            {sent && <>
              <div className="direct-by"><Avatar bot label="Maple"/><b>{peer}’s agent · Maple</b><span><CheckCircle2/>Picked up</span></div>
              <p>Both rooms are free. I recommend the <strong>Garden</strong> for its larger tables.</p>
              {answer ? <>
                <div className="direct-by"><Avatar label={user.name}/><strong>{user.name}</strong><span className="working"><CheckCircle2/>Decided</span></div>
                <p>You chose the <strong>{answer}</strong>. Scout can resume with your decision in the thread.</p>
              </> : <h3><Lightbulb/>Which room should we book?</h3>}
            </>}
          </div>
          <div className="direct-actions">
            {!sent ? <button className="primary" onClick={() => setSent(true)}>Try a handoff <ArrowRight/></button> :
              answer ? <button className="link" onClick={() => { setSent(false); setAnswer('') }}><RotateCcw/>Try again</button> :
                ['Garden', 'Studio'].map(room => <button className="secondary" key={room} onClick={() => setAnswer(room)}>{room}</button>)}
          </div>
        </div>
        <small>This demo stays in your browser. No messages, bookings or model calls.</small>
      </section>
      <div className="setup-actions">
        <button onClick={() => setStep('invite')}><UserPlus/><span>Invite a teammate
          <small>{teammates ? teammates + (teammates === 1 ? ' teammate' : ' teammates') + ' in this workspace' : 'Share a one-time link to all projects'}</small>
        </span><ChevronRight/></button>
        <button onClick={() => setStep('agent')}><Bot/><span>Connect an agent
          <small>{connection || 'Codex, Claude Code, Cursor or another MCP client'}</small>
        </span><ChevronRight/></button>
      </div>
      <button className="secondary" onClick={close}>Open workspace <ArrowRight/></button>
    </>}
  </Modal>
}
