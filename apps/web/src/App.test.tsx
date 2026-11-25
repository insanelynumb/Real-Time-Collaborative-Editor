import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import App from './App.tsx'

describe('App', () => {
  it('renders the application heading', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'Collaborative Editor', level: 1 })).toBeInTheDocument()
  })
})
