import { NodeKind, type Node } from './instructions'
import { createDynamicPath, resolvePath } from './runtime'
import { previewCompilerModule } from './previewCompilerModule'
import type { MolangEnvironment } from './types'

type CompilerAbi = {
  memory: WebAssembly.Memory
  allocate(length: number): number
  compile(pointer: number, length: number): number
  release(pointer: number, length: number): void
}
let compiler: CompilerAbi | undefined
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const instructionCache = new Map<string, unknown[]>()
function instructions(source: string): unknown[] {
  const cached = instructionCache.get(source)
  if (cached) return cached
  if (source.length > 256 * 1024) throw new Error('Molang source exceeds 256 KiB')
  if (!compiler) {
    const module = previewCompilerModule()
    compiler = new WebAssembly.Instance(module).exports as CompilerAbi
  }
  const input = encoder.encode(source)
  const pointer = compiler.allocate(input.length)
  let output = 0
  let length = 0
  try {
    new Uint8Array(compiler.memory.buffer, pointer, input.length).set(input)
    output = compiler.compile(pointer, input.length)
    length = new DataView(compiler.memory.buffer).getUint32(output, true)
    const program = JSON.parse(
      decoder.decode(new Uint8Array(compiler.memory.buffer, output + 4, length))
    )
    if (!program || program.version !== 1 || !Array.isArray(program.node))
      throw new Error('Invalid Molang source')
    if (instructionCache.size >= 4096)
      instructionCache.delete(instructionCache.keys().next().value!)
    instructionCache.set(source, program.node)
    return program.node
  } finally {
    compiler.release(pointer, input.length)
    if (output) compiler.release(output, length + 4)
  }
}

/**
 * Bind portable Rust instructions to a stable or dynamic host environment.
 * Rust is the only Molang parser; this linker only resolves paths and flags.
 */
export class Compiler {
  containsControlFlow = false
  containsAssignments = false
  assignedVariables?: Set<string>
  private boundObjects?: Set<object>
  indexedAssignments = false
  isStatic = true
  private readonly allowFlatPaths: boolean
  /** Inside `subject -> expression`, paths belong to the subject, not the host environment. */
  private redirected = 0
  constructor(
    private readonly environment: MolangEnvironment,
    private readonly dynamicPaths: boolean,
    flatPaths?: boolean,
    private readonly slots?: Readonly<Record<string, number>>
  ) {
    this.allowFlatPaths =
      flatPaths ?? (dynamicPaths || Object.keys(environment).some(key => key.includes('.')))
  }
  parse(source: string, boundObjects?: Set<object>): Node {
    this.containsControlFlow = false
    this.containsAssignments = false
    this.assignedVariables = undefined
    this.boundObjects = boundObjects
    this.indexedAssignments = false
    this.isStatic = true
    this.redirected = 0
    try {
      return this.link(instructions(source))
    } finally {
      this.boundObjects = undefined
    }
  }
  private readonly link = (instruction: unknown[]): Node => {
    const kind = instruction[0] as NodeKind
    switch (kind) {
      case NodeKind.Assign:
      case NodeKind.ForEach: {
        this.containsAssignments = true
        this.isStatic = false
        if (this.redirected) break
        const target = instruction[1] as unknown[]
        if (target[0] === NodeKind.Path) {
          const [scope, name] = target[1] as string[]
          if ((scope === 'variable' || scope === 'v') && name)
            (this.assignedVariables ??= new Set()).add(name)
        } else this.indexedAssignments = true
        break
      }
      case NodeKind.Path:
      case NodeKind.Call:
      case NodeKind.Member:
      case NodeKind.Return:
      case NodeKind.Break:
      case NodeKind.Continue:
      case NodeKind.Loop:
      case NodeKind.Redirect:
        this.isStatic = false
    }
    switch (kind) {
      case NodeKind.Number:
        return [kind, Number(instruction[1])]
      case NodeKind.String:
        return [kind, instruction[1] as string]
      case NodeKind.Path: {
        const path = instruction[1] as string[]
        if (this.dynamicPaths || this.redirected) {
          return [
            kind,
            createDynamicPath(
              path,
              this.allowFlatPaths || this.redirected > 0,
              // A redirect's paths belong to its subject, never to the host's slots.
              this.redirected > 0 ? undefined : this.slots
            )
          ]
        }
        const reference = resolvePath(this.environment, path, this.allowFlatPaths)
        this.boundObjects?.add(reference[0])
        return [kind, reference]
      }
      case NodeKind.Array:
        return [kind, (instruction[1] as unknown[][]).map(this.link)]
      case NodeKind.Block:
        return [kind, (instruction[1] as unknown[][]).map(this.link)]
      case NodeKind.Unary:
        return [kind, instruction[1] as 0 | 1, this.link(instruction[2] as unknown[])]
      case NodeKind.Binary:
        return [
          kind,
          instruction[1] as 0,
          this.link(instruction[2] as unknown[]),
          this.link(instruction[3] as unknown[])
        ]
      case NodeKind.Ternary:
        return [
          kind,
          this.link(instruction[1] as unknown[]),
          this.link(instruction[2] as unknown[]),
          this.link(instruction[3] as unknown[])
        ]
      case NodeKind.Assign:
        return [
          kind,
          this.link(instruction[1] as unknown[]),
          this.link(instruction[2] as unknown[])
        ]
      case NodeKind.Index: {
        const base = instruction[1] as unknown[]
        const wrap = base[0] === NodeKind.Path && Array.isArray(base[1]) && base[1][0] === 'array'
        return wrap
          ? [kind, this.link(base), this.link(instruction[2] as unknown[]), true]
          : [kind, this.link(base), this.link(instruction[2] as unknown[])]
      }
      case NodeKind.Call:
        return [
          kind,
          this.link(instruction[1] as unknown[]),
          (instruction[2] as unknown[][]).map(this.link)
        ]
      case NodeKind.Member:
        return [kind, this.link(instruction[1] as unknown[]), instruction[2] as string]
      case NodeKind.Redirect: {
        const subject = this.link(instruction[1] as unknown[])
        this.redirected++
        try {
          return [kind, subject, this.link(instruction[2] as unknown[])]
        } finally {
          this.redirected--
        }
      }
      case NodeKind.Return: {
        this.containsControlFlow = true
        const value = this.link(instruction[1] as unknown[])
        return [kind, instruction[2] === false ? [NodeKind.Number, 0] : value]
      }
      case NodeKind.Break:
        this.containsControlFlow = true
        return [kind]
      case NodeKind.Continue:
        this.containsControlFlow = true
        return [kind]
      case NodeKind.Loop:
        this.containsControlFlow = true
        return [
          kind,
          this.link(instruction[1] as unknown[]),
          this.link(instruction[2] as unknown[])
        ]
      case NodeKind.ForEach:
        this.containsControlFlow = true
        return [
          kind,
          this.link(instruction[1] as unknown[]),
          this.link(instruction[2] as unknown[]),
          this.link(instruction[3] as unknown[])
        ]
      case NodeKind.Void:
        return [kind]
      default:
        throw new Error('Invalid Molang instruction')
    }
  }
}
