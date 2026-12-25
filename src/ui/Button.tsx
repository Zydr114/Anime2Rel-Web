import type { ReactNode } from 'react'
import { Button as AriaButton, type ButtonProps as AriaButtonProps } from 'react-aria-components'
import clsx from 'clsx'

export type ButtonVariant = 'filled' | 'tonal' | 'outlined' | 'text'

export interface ButtonProps extends Omit<AriaButtonProps, 'className' | 'children'> {
  variant?: ButtonVariant
  size?: 'sm' | 'md'
  className?: string
  children?: ReactNode
}

export function Button({ variant = 'outlined', size = 'md', className, children, ...rest }: ButtonProps) {
  return (
    <AriaButton {...rest} className={clsx('md-btn', variant, size === 'sm' && 'sm', className)}>
      {children}
    </AriaButton>
  )
}
