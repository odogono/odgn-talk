defmodule NorthTalk.Capability do
  @moduledoc """
  A Capability: named Operations a Script calls with `ask` and `tell`, each
  answered by an Elixir function.

      defmodule MyApp.Inventory do
        use NorthTalk.Capability, name: "inventory", timeout: 2_000

        operation "count", args: ["text"], result: "number", cost: 1
        def count([sku], _call), do: {:ok, MyApp.Stock.count(sku)}

        operation "reserve", mode: :suspending, args: ["text"], result: "text", cost: 5,
          errors: [%{code: "sold out"}]
        def reserve([sku], call) do
          MyApp.Orders.reserve_later(sku, call.id)
          {:defer, call.id}
        end
      end

  Each `operation/2` names an Operation and declares it. Its callback is the
  function of the same name and arity 2, or the one `function:` names. It
  gets the Script's arguments as a list, already converted by
  `NorthTalk.Value`, and a `NorthTalk.Call`.

  ## Declarations

    * `:mode` - `:immediate` (the default), `:suspending` or `:fire_and_forget`.
    * `:ask` - `"for"` for an immediate or suspending Operation named for
      what it gives, so a Script calls it `ask clock for now` rather than
      `ask clock to now` (ADR 0185). Omitted, the call is written with `to`.
      The Core checks the word at load and refuses any other value.
    * `:args`, `:result` - Shapes, in the Host Manifest's data spelling, such
      as `"text"` or `%{"list" => "number"}`.
    * `:labels` - Argument Labels, one word for each argument after the
      first, such as `["to"]` for `args: ["text", "text"]`, so a Script may
      call `ask world to move a to b` as well as `ask world to move a, b`.
      The Core checks them at load and refuses a wrong length or a word that
      can't be a label; the callback still gets positional arguments.
    * `:cost` - Fuel as an integer, or `%{fuel: f, alloc: a}`.
    * `:max_pending` - for a suspending Operation, the wait in milliseconds
      before the Core times the call out.
    * `:errors` - the declared failures, as `%{code: c, fields: [...]}`.
      Omitted, any code may be raised.
    * `:scope` - a Capability Scope this immediate Operation opens,
      `%{opens: name, abandon: op}`, or closes, `%{closes: name}`.
    * `:segment_bound` - `true` for an immediate or fire-and-forget
      Operation whose effects belong to the Segment's participant (ADR 0205).
    * `:command` - `true` to let Scripts also call the Operation as a Host
      Command, by its name alone, as in `moveTo thing, place` (ADR 0094).
    * `:description`, `:examples` - documentation for tooling.

  ## Lifecycle hooks

  A Capability with Segment-bound Operations defines `effect/2`, the
  Segment participant's `begin`, `commit` and `rollback` hooks. It gets the
  phase, `:begin`, `:commit` or `:rollback`, and a `NorthTalk.Effect`, and
  returns `:ok`, `:failed` or `:unknown`, optionally as
  `{status, detail}`. A raise, an exit, a timeout or anything else is
  `:unknown`, which stops the Group. Each Grant is then its own Segment
  Coordinator, so a second Segment-bound Grant in one Segment raises
  `segment participant conflict`.

  To let Grants share a Segment's participant, define `coordinator/1`
  instead. It gets a Grant's binding when the Grant is created and returns
  that Grant's Segment Coordinator: a hook taking the same arguments as
  `effect/2`, as a function of arity 2 or `{module, function}`. Grants whose
  coordinators are equal terms, from this Capability or another, share one
  participant, and the hook's `NorthTalk.Effect` lists every enrolled Grant.
  A Capability defines `effect/2` or `coordinator/1`, not both.

  A Capability may define `release/1`, its Grant release hook. It gets a
  `NorthTalk.Release` when one Script's named Grant stops being effective,
  and drops what it holds for it. Its result and any failure are ignored.

  `from_functions/3` takes them as the `:effect`, `:coordinator` and
  `:release` options.

  ## The musical clock

  A Host whose Scripts keep musical time, such as `wait 8 bars`, makes its
  musical clock with `musical_clock/2`, defines it like any Capability, and
  gives a Grant of it to `NorthTalk.new_group/3` and `NorthTalk.restore/4`
  as `:musical_clock`. Every Script of that Group then holds it under the
  reserved Grant name `musical-clock`, which `NorthTalk.load/4` refuses.

  ## Results

  A callback returns:

    * `{:ok, value}` - the Operation's result. For a suspending Operation it
      answers the call.
    * `{:error, failure}` - a declared failure, raised in the Script. A failure
      is a code, or `%{code: c, message: m, data: map}`.
    * `:noreply` - for a fire-and-forget Operation, which has no result.
    * `{:defer, ref}` - for a suspending Operation, settled later by
      `NorthTalk.answer/3` or `NorthTalk.fail/3` with the same `ref`, which
      must be unique among the owner's deferred calls.

  Anything else, a raise, an exit or a timeout is a Host failure: the Script
  raises `host error` and the detail goes in a `call failed` report.

  ## Where callbacks run

  Every callback runs in its own monitored Task, never in the Instance
  Owner. The owner waits for an immediate or fire-and-forget callback, or a
  lifecycle hook, up to the Capability's `:timeout`, 5 s by default, before
  the Run carries on. Meanwhile, when the reactor offers `paused-inputs-v1`,
  the owner admits calls for the callback's Group, from the callback or any
  other process, in the order they arrive: `deliver/4`, `broadcast/3`,
  `request/5`, `send_request/4`, `decide/4`, `decide_broadcast/3`, `call/4`,
  `set_parent/3`, `dispose/2`, `stop/3`, `libraries/1`, `object_by_id/3`,
  `object/5` (when its `NorthTalk.ObjectKind` is already defined on the
  owner), `answer/3`, `fail/3` and `settle/3`. Each is admitted at once, and
  a Stop lands before the callback's result is used; queued inputs (including
  `dispose/2`) wait for the next Pump. So a callback must not wait for a Run
  that needs its own Group, as `request/5` or `call/4` does. Calls on a
  closed Group still return `group closed`. Any other call the callback makes
  to its owner (including `object/5` for an undefined Kind), or without the
  feature any call but `versions/1`, `memory/1`, `release/1`, `await/2` and
  `release_pending/1`, is refused with `reentrant call`; other processes'
  calls wait. A suspending callback runs while the owner carries on, with no
  timeout of its own: the call waits until it is settled, or until the Core
  abandons it, at its `max_pending`, the Script's wait limit or when its Run
  ends. Abandoning a call kills its Task or forgets its deferred ref, and so
  does the owner's shutdown. A suspending callback may call its owner, but
  must not wait for a Run that needs this call settled to progress.
  """

  @enforce_keys [:name]
  defstruct [:name, :effect, :coordinator, :release, :standard, timeout: 5_000, musical_clock: false, operations: %{}]

  @musical_clock "musical-clock"

  @type failure :: String.t() | %{required(:code) => String.t(), optional(atom) => term}
  @type result :: {:ok, term} | {:error, failure} | :noreply | {:defer, term}

  @modes %{immediate: "immediate", suspending: "suspending", fire_and_forget: "fire-and-forget"}

  defmacro __using__(opts) do
    quote do
      import NorthTalk.Capability, only: [operation: 1, operation: 2]
      Module.register_attribute(__MODULE__, :north_talk_operations, accumulate: true)
      @north_talk_capability unquote(opts)
      @before_compile NorthTalk.Capability
    end
  end

  @doc "Declares an Operation of the Capability being defined."
  defmacro operation(name, opts \\ []) do
    quote do
      @north_talk_operations {unquote(name), unquote(opts)}
    end
  end

  defmacro __before_compile__(env) do
    opts = Module.get_attribute(env.module, :north_talk_capability)
    ops = env.module |> Module.get_attribute(:north_talk_operations) |> Enum.reverse()

    for {name, op_opts} <- ops do
      fun = Keyword.get(op_opts, :function, String.to_atom(name))

      unless Module.defines?(env.module, {fun, 2}) do
        raise CompileError,
          file: env.file,
          description: "Operation #{inspect(name)} needs #{inspect(env.module)}.#{fun}/2"
      end
    end

    hooks =
      [effect: 2, coordinator: 1, release: 1]
      |> Enum.filter(fn {hook, arity} -> Module.defines?(env.module, {hook, arity}) end)
      |> Enum.map(fn {hook, _} -> {hook, {env.module, hook}} end)

    quote do
      @doc false
      def __capability__ do
        NorthTalk.Capability.build(
          unquote(Keyword.fetch!(opts, :name)),
          for {name, op_opts} <- unquote(Macro.escape(ops)) do
            fun = Keyword.get(op_opts, :function, String.to_atom(name))
            {name, op_opts, {__MODULE__, fun}}
          end,
          unquote(Keyword.delete(opts, :name) ++ hooks)
        )
      end
    end
  end

  @doc """
  A Capability from plain functions, for tests and quick experiments.
  `operations` maps each Operation's name to `{declaration, fun}`, where `fun`
  takes the arguments and a `NorthTalk.Call`. `:effect`, `:coordinator` and
  `:release` are the lifecycle hooks, as functions of arity 2, 1 and 1.
  """
  def from_functions(name, operations, opts \\ []) do
    build(name, Enum.map(operations, fn {op, {decl, fun}} when is_function(fun, 2) -> {op, decl, fun} end), opts)
  end

  @doc false
  def build(name, operations, opts) do
    if opts[:effect] && opts[:coordinator],
      do: raise(ArgumentError, "Capability #{name} takes effect or coordinator, not both")

    ops =
      Map.new(operations, fn {op, decl, fun} ->
        {op, %{mode: Keyword.get(decl, :mode, :immediate), declaration: declaration(op, decl), fun: fun}}
      end)

    %__MODULE__{
      name: name,
      timeout: Keyword.get(opts, :timeout, 5_000),
      operations: ops,
      effect: opts[:effect],
      coordinator: opts[:coordinator],
      release: opts[:release]
    }
  end

  @doc """
  The musical clock (spec chapter 9, The musical clock; ADR 0166): the
  Capability `musical-clock`, whose one suspending Operation, `wait`, takes
  a whole count of bars or beats, 1 or more, as a `NorthTalk.Quantity` such
  as `8 bars`, and answers Nothing once that many have passed on the Host's
  Transport. It has no `max_pending`, so a call waits however long it takes,
  and no error catalogue, so any failure raises its code in the Run.

  `wait` takes the count and a `NorthTalk.Call`, as a function of arity 2 or
  `{module, function}`, and returns a suspending callback's result:
  `{:ok, nil}`, `{:error, failure}` or `{:defer, ref}`.

  Options:

    * `:cost` - required: `wait`'s Fuel, as for `operation/2`.
    * `:release` - the Grant release hook, of arity 1.

      clock = NorthTalk.Capability.musical_clock(&MyApp.Transport.wait/2, cost: 1)
      :ok = NorthTalk.define_capability(owner, clock)
      {:ok, grant} = NorthTalk.grant(owner, clock)
      {:ok, group} = NorthTalk.new_group(owner, "song", musical_clock: grant)
  """
  def musical_clock(wait, opts) do
    unless is_function(wait, 2) or match?({m, f} when is_atom(m) and is_atom(f), wait),
      do: raise(ArgumentError, "a musical clock needs a wait function of arity 2")

    cost = Keyword.get(opts, :cost) || raise(ArgumentError, "a musical clock needs a cost for wait")

    decl = [
      mode: :suspending,
      args: [%{"oneOf" => [%{"unitKind" => "bar"}, %{"unitKind" => "beat"}]}],
      result: "nothing",
      cost: cost
    ]

    capability = build(@musical_clock, [{"wait", decl, fn [count], call -> hook(wait, [count, call]) end}], opts)
    %{capability | musical_clock: true}
  end

  @doc "The Capability a module or a `from_functions/3` value stands for."
  def resolve(%__MODULE__{} = capability), do: capability
  def resolve(module) when is_atom(module), do: module.__capability__()

  @doc false
  def declarations(%__MODULE__{operations: ops}), do: Enum.map(ops, fn {_, op} -> op.declaration end)

  @doc false
  def invoke(%{fun: {module, fun}}, args, call), do: apply(module, fun, [args, call])
  def invoke(%{fun: fun}, args, call), do: fun.(args, call)

  @doc false
  def hook({module, fun}, args), do: apply(module, fun, args)
  def hook(fun, args) when is_function(fun), do: apply(fun, args)

  defp declaration(name, decl) do
    mode = Keyword.get(decl, :mode, :immediate)
    unless Map.has_key?(@modes, mode), do: raise(ArgumentError, "unknown mode #{inspect(mode)}")

    [
      {"name", name},
      {"mode", @modes[mode]},
      {"ask", decl[:ask]},
      {"args", Keyword.get(decl, :args, [])},
      {"labels", labels(decl[:labels])},
      {"result", decl[:result]},
      {"cost", cost(Keyword.get(decl, :cost, 0))},
      {"maxPending", decl[:max_pending]},
      {"errors", decl[:errors] && Enum.map(decl[:errors], &error_decl/1)},
      {"scope", decl[:scope] && scope(decl[:scope])},
      {"segmentBound", if(decl[:segment_bound], do: true)},
      {"command", if(decl[:command], do: true)},
      {"description", decl[:description]},
      {"examples", decl[:examples]}
    ]
    |> Enum.reject(fn {_, v} -> is_nil(v) end)
    |> Map.new()
  end

  # An empty list is the same as none, so it isn't sent.
  defp labels(nil), do: nil
  defp labels([]), do: nil
  defp labels(labels) when is_list(labels), do: labels

  defp cost(fuel) when is_integer(fuel), do: %{"fuel" => fuel}
  defp cost(%{} = c), do: %{"fuel" => c[:fuel] || 0, "alloc" => c[:alloc] || 0}

  defp scope(%{opens: opens, abandon: abandon}), do: %{"opens" => opens, "abandon" => abandon}
  defp scope(%{closes: closes}), do: %{"closes" => closes}

  defp error_decl(%{code: code} = e), do: %{"code" => code, "fields" => Map.get(e, :fields, [])}
end

defmodule NorthTalk.Call do
  @moduledoc """
  One Operation call, as its callback sees it: the call `id`, unique within
  its Group, the `group` and `script` making it, the `grant` name the Script
  used and that Grant's `binding`, the `capability` and `operation`, the
  `mode`, and `now`, the Pump's Clock reading as `$instant` text. `run` and
  `segment` identify where it was made, `scope` names the Capability Scope a
  lifecycle Operation opens or closes, and `automatic` is `true` for the
  Core's own abandonment of a scope left open. `delivery` is the delivery id
  of the Host Delivery that started the Run, or `nil` when none did.
  """
  defstruct [
    :id,
    :owner,
    :group,
    :script,
    :grant,
    :binding,
    :capability,
    :operation,
    :mode,
    :now,
    :run,
    :segment,
    :scope,
    :delivery,
    automatic: false
  ]
end

defmodule NorthTalk.Effect do
  @moduledoc """
  One Segment lifecycle crossing, as a Capability's `effect/2` sees it: the
  `group`, `script`, `run` and `segment`, the `phase`, the first enrolled
  Grant's name and binding as `grant` and `binding`, every enrolled Grant as
  `grants`, `[{name, binding}]` in enrollment order, the `coordinator` name if
  any, and `now`, the Group's last Clock reading.
  """
  defstruct [:group, :script, :run, :segment, :phase, :grant, :binding, :coordinator, :now, grants: []]
end

defmodule NorthTalk.Release do
  @moduledoc """
  A Grant that stopped being effective for one Script, as a Capability's
  `release/1` sees it: the `group`, `script`, `grant` name and its `binding`,
  the `reason`, `:stop`, `:reload`, `:revoke` or `:disable`, and `now`, the
  Group's last Clock reading.
  """
  defstruct [:group, :script, :grant, :binding, :reason, :now]
end

defmodule NorthTalk.Grant do
  @moduledoc """
  A Grant of some of a Capability's Operations, with the Host's own
  `binding`, which every call through it reads. Pass it to `NorthTalk.load/4`
  under the name the Script uses: `grants: %{"stock" => grant}`. One Grant may
  be given to many Scripts, and one Capability granted under several names
  with different bindings. `coordinator` is the Segment Coordinator its
  Capability's `coordinator/1` mapped the binding to, or `nil`.
  """
  defstruct [:owner, :handle, :capability, :binding, :coordinator]
end
