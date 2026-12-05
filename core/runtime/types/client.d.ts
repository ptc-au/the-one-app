// Minimal ambient types for Solid 2.0 and `ui` used when typechecking screen routes outside `core/ui`.
declare module "solid-js/jsx-runtime" {
  export namespace JSX {
    type Element = unknown;
    interface ElementChildrenAttribute {
      children: {};
    }
    interface IntrinsicElements {
      [elemName: string]: Record<string, unknown>;
    }
  }
}

declare module "solid-js" {
  export type Accessor<T> = () => T;
  export function createSignal<T>(initial: T): [Accessor<T>, (next: T | ((prev: T) => T)) => T];
  export function createMemo<T>(fn: () => Promise<T>): Accessor<T | undefined>;
  export function createMemo<T>(fn: () => T): Accessor<T>;
  export function createOptimisticStore<T extends object>(
    source: () => Promise<T>,
    initial: T,
  ): [T, (mutate: (draft: T) => void) => void];
  export function Show<T>(props: {
    readonly when: T | undefined | null | false;
    readonly fallback?: unknown;
    readonly children: unknown | ((item: Accessor<NonNullable<T>>) => unknown);
  }): unknown;
  export function For<T>(props: {
    readonly each: readonly T[] | undefined;
    readonly children: (item: Accessor<T>, index: Accessor<number>) => unknown;
  }): unknown;
}

declare module "ui" {
  export function Screen(props: { readonly heading: string; readonly back?: boolean; readonly children?: unknown }): unknown;
  export function List<T>(props: {
    readonly each: readonly T[];
    readonly keyed: (item: T) => string;
    readonly children: (item: () => T) => unknown;
  }): unknown;
  export function List(props: { readonly children?: unknown }): unknown;
  export function Row(props: {
    readonly heading: string;
    readonly text?: string;
    readonly end?: unknown;
    readonly current?: boolean;
    readonly onPress?: () => void;
  }): unknown;
  export function Section(props: { readonly heading: string; readonly children?: unknown }): unknown;
  export function Button(props: {
    readonly variant?: "primary" | "outline";
    readonly loading?: boolean;
    readonly onPress?: () => void;
    readonly children?: unknown;
  }): unknown;
  export function Input(props: {
    readonly value: string;
    readonly placeholder?: string;
    readonly onChangeText: (value: string) => void;
  }): unknown;
  export function Text(props: { readonly children?: unknown }): unknown;
  export function Badge(props: { readonly variant?: "default" | "destructive"; readonly children?: unknown }): unknown;
  export function Empty(props: { readonly children?: unknown }): unknown;
}
