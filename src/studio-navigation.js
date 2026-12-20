// #studio can show the default project before its first step is selected.
export function isStudioStepChange(previous, next) {
  const [from, project, step] = previous.split('/')
  const [to, nextProject, nextStep] = next.split('/')
  return from === 'studio' && to === 'studio' && Boolean(step || nextStep)
    && (!project || !nextProject || project === nextProject)
}
