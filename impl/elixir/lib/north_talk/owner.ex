defmodule NorthTalk.Owner do
  @moduledoc false
  # The Instance Owner: the one process that holds a reactor instance and
  # conducts every Message Layer exchange with it, one complete exchange at a
  # time, including the needs answered inside it. Use it through `NorthTalk`.

  use GenServer

  alias NorthTalk.{
    Binary,
    Call,
    Capability,
    Clock,
    Effect,
    Grant,
    Group,
    HostError,
    Library,
    LoadError,
    Object,
    ObjectKind,
    Release,
    Restored,
    Result,
    ScriptError,
    Transport,
    Value,
    Verdict
  }

  alias NorthTalk.Generated.Envelope

  @protocol 1
  @paused_inputs "paused-inputs-v1"
  @elements "object-elements-v1"
  @climb "climb-v1"
  @default_fuel_slice 10_000
  @musical_clock "musical-clock"

  defstruct [
    :transport,
    :versions,
    :drive,
    :clock,
    :fuel_slice,
    :fuel_cap,
    :reports_to,
    :limits,
    :tasks,
    # The tokens of Function Values held by the Host, by handle id.
    :functions,
    # Whether the Session negotiated the binary fields envelope (ADR 0110).
    request_pump: false,
    callbacks: false,
    # Whether a callback's inputs are admitted before its result (#884).
    paused_inputs: false,
    live_runs: false,
    group_exchanges: false,
    batch_reload: false,
    closed: %{},
    reservations: %{},
    completions: %{},
    target_holds: false,
    target_retirement: false,
    causal_work: false,
    ref: 0,
    # The last correlation token sent; tokens are never reused.
    token: 0,
    # Pending handles of combined calls, by id: their Group, delivery,
    # retained result and awaiters, each by its timeout ref.
    handles: %{},
    groups: %{},
    waiters: %{},
    # Capabilities by name, and each loaded Script's Grants by
    # {group, script, grant name}.
    capabilities: %{},
    bindings: %{},
    # The Message Layer's name for each Segment Coordinator, by the term
    # a Capability's coordinator/1 returned (ADR 0069).
    coordinators: %{},
    # Suspending calls not yet settled, by {group, call id}: their Task's
    # monitor ref, or their deferred ref, each indexed back to the call.
    calls: %{},
    monitors: %{},
    deferred: %{},
    # While a restore asks for Grants: how the caller rebinds them, and the
    # restored Group's musical clock.
    restoring: nil,
    restoring_clock: nil,
    # While a restore asks for Host Objects: how the caller resolves them.
    resolving: nil,
    # Whether the Session negotiated object-elements-v1.
    elements: false,
    # Object Kinds by name, and each Group's Host Objects by
    # {group, kind, id}: their native term and whether they are disposed.
    kinds: %{},
    objects: %{}
  ]

  def start_link(opts) do
    {gen_opts, opts} = Keyword.split(opts, [:name])
    GenServer.start_link(__MODULE__, opts, gen_opts)
  end

  @impl true
  def init(opts) do
    module = Keyword.get(opts, :transport, Transport.Wasi)

    transport_opts =
      Keyword.drop(opts, [:transport, :drive, :fuel_slice, :fuel_cap, :reports_to, :limits, :binary_callbacks])

    {:ok, tasks} = Task.Supervisor.start_link()

    with {:ok, limits} <- limits(Keyword.get(opts, :limits, [])),
         {:ok, transport} <- module.start(transport_opts),
         :ok <- stop_with_owner(transport),
         state = %__MODULE__{
           transport: transport,
           tasks: tasks,
           functions: :ets.new(:north_talk_functions, [:protected]),
           drive: Keyword.get(opts, :drive, :auto),
           clock: Clock.start(),
           fuel_slice: Keyword.get(opts, :fuel_slice, @default_fuel_slice),
           fuel_cap: Keyword.get(opts, :fuel_cap, 0),
           reports_to: opts[:reports_to],
           limits: limits
         },
         {{:ok, versions}, state} <- exchange(state, "hello", %{"protocol" => @protocol}),
         :ok <- check_versions(versions),
         {:ok, state} <- negotiate(state, versions, opts) do
      {:ok, %{state | versions: plain(versions)}}
    else
      {{:error, error}, state} ->
        Transport.stop(state.transport)
        Supervisor.stop(tasks)
        {:stop, error}

      {:error, error} ->
        Supervisor.stop(tasks)
        {:stop, error}
    end
  end

  # A Core that offers the fields envelope is asked for it by a second hello,
  # since an older Core refuses a feature it doesn't know.
  defp negotiate(state, versions, opts) do
    offered = versions["features"] || []
    want_callbacks? = Keyword.get(opts, :binary_callbacks, Application.get_env(:north_talk, :binary_callbacks, false))
    pump? = Binary.feature() in offered
    callbacks? = want_callbacks? and Binary.callbacks_feature() in offered
    paused? = @paused_inputs in offered
    groups? = "group-exchanges-v1" in offered
    batch? = groups? and "batch-reload-v1" in offered
    live_runs? = "live-runs-v1" in offered
    holds? = paused? and "target-holds-v1" in offered
    retirement? = holds? and "target-retirement-v1" in offered
    causal? = paused? and "abandoned-before-needs-v1" in offered and "cancel-causal-work-v1" in offered
    elements? = @elements in offered
    climb? = @climb in offered

    required = NorthTalk.Artifact.required_features()

    features =
      required ++
        if(pump?, do: [Binary.feature()], else: []) ++
        if(callbacks?, do: [Binary.callbacks_feature()], else: []) ++
        if(paused?, do: [@paused_inputs], else: []) ++
        if(groups?, do: ["group-exchanges-v1"], else: []) ++
        if(batch?, do: ["batch-reload-v1"], else: []) ++
        if(live_runs?, do: ["live-runs-v1"], else: []) ++
        if(holds?, do: ["target-holds-v1"], else: []) ++
        if(retirement?, do: ["target-retirement-v1"], else: []) ++
        if(causal?, do: ["abandoned-before-needs-v1", "cancel-causal-work-v1"], else: []) ++
        if(elements?, do: [@elements], else: []) ++ if(climb?, do: [@climb], else: [])

    case exchange(state, "hello", %{"protocol" => @protocol, "features" => features}) do
      {{:ok, hello}, state} ->
        if missing = Enum.find(required, &(&1 not in (hello["features"] || []))) do
          {{:error, %HostError{code: "incompatible core", detail: "missing feature #{missing}"}}, state}
        else
          {:ok,
           %{
             state
             | request_pump: pump?,
               group_exchanges: groups? and "group-exchanges-v1" in (hello["features"] || []),
               batch_reload:
                 batch? and "batch-reload-v1" in (hello["features"] || []) and
                   "group-exchanges-v1" in (hello["features"] || []),
               live_runs: live_runs? and "live-runs-v1" in (hello["features"] || []),
               callbacks: callbacks?,
               paused_inputs: paused?,
               target_holds: holds?,
               target_retirement: retirement?,
               causal_work: causal?,
               elements: elements?
           }}
        end

      other ->
        other
    end
  end

  # The backend is unlinked, and terminate/2 does not run when the owner is
  # killed, so a watcher closes the instance whenever the owner exits.

  # A seed in chapter 9's integer encoding: text from 2^53 up.
  defp seed_field(seed) when is_integer(seed) and seed >= 0 and seed < 9_007_199_254_740_992, do: seed
  defp seed_field(seed) when is_integer(seed) and seed >= 0, do: Integer.to_string(seed)
  defp seed_field(seed), do: seed

  defp stop_with_owner(transport) do
    owner = self()

    spawn(fn ->
      monitor = Process.monitor(owner)

      receive do
        {:DOWN, ^monitor, :process, ^owner, _} -> Transport.stop(transport)
      end
    end)

    :ok
  end

  defp check_versions(versions) do
    features = versions["features"] || []
    missing = NorthTalk.Artifact.required_features() -- features

    cond do
      not is_binary(versions["core"]) ->
        {:error, %HostError{code: "incompatible core", detail: inspect(plain(versions))}}

      versions["saveFormat"] != NorthTalk.Artifact.save_format() ->
        {:error,
         %HostError{
           code: "incompatible core",
           detail: "save format #{inspect(versions["saveFormat"])}, not #{NorthTalk.Artifact.save_format()}"
         }}

      missing != [] ->
        {:error, %HostError{code: "incompatible core", detail: "missing features #{Enum.join(missing, ", ")}"}}

      true ->
        :ok
    end
  end

  @limits %{
    fuel_per_run: "fuelPerRun",
    alloc_per_run: "allocPerRun",
    persistent_state: "persistentState",
    call_depth: "callDepth",
    pattern_size: "patternSize",
    mailbox_depth: "mailboxDepth",
    max_wait_ms: "maxWaitMs",
    max_join: "maxJoin",
    cleanup_budget: "cleanupBudget"
  }

  defp limits(opts) do
    Enum.reduce_while(opts, {:ok, %{}}, fn
      {key, n}, {:ok, acc} when is_map_key(@limits, key) and is_integer(n) and n >= 0 ->
        {:cont, {:ok, Map.put(acc, @limits[key], n)}}

      other, _ ->
        {:halt, {:error, %HostError{code: "invalid value", detail: "#{inspect(other)} is not a limit"}}}
    end)
  end

  @impl true
  def terminate(reason, %__MODULE__{transport: transport} = state) do
    {code, detail} =
      case reason do
        {:shutdown, :trapped} -> {"instance trapped", inspect(Process.get(:north_talk_fault))}
        {:shutdown, {:instance_lost, _}} -> {"instance lost", inspect(reason)}
        _ -> {"instance closed", inspect(reason)}
      end

    fail_waiters(state, %HostError{code: code, detail: detail})
    for {_, {:task, pid, _}} <- state.calls, do: Process.exit(pid, :kill)
    Transport.stop(transport)
  end

  @impl true
  def handle_call(:versions, _from, state), do: {:reply, state.versions, state}

  def handle_call(:memory, _from, state),
    do: {:reply, %{linear: Transport.memory_bytes(state.transport), host: :erlang.memory(:total)}, state}

  def handle_call({:release, %NorthTalk.Function{id: id}}, _from, state) do
    :ets.delete(state.functions, id)
    {:reply, :ok, state}
  end

  # Every Script Group call uses `{:group, name, class, op}`, where `class` is
  # `:input | :worker` for paused-crossing admission (distinct from the Glossary's
  # broader "Host Input" term). One guard catches every closed-Group call.
  def handle_call({:group, g, _, _}, _from, state) when not is_map_key(state.groups, g),
    do: {:reply, {:error, no_group(g)}, state}

  # Closing leaves nothing of the Group behind: its suspending calls stop
  # as if abandoned, so a late settlement is an unknown ref, not a pump of
  # a Group that is gone. A queued {:pump, g} finds no Group and is ignored.
  def handle_call({:group, g, :worker, :close_group}, _from, state) do
    case if(state.group_exchanges, do: exchange(state, "drop-group", %{"group" => g}), else: {{:ok, nil}, state}) do
      {{:ok, _}, state} -> close_group(state, g)
      {error, state} -> {:reply, error, state}
    end
  end

  # Group handles contain the owner's pid and name. Preserve the previous
  # single-use names even after freeing the guest, so old handles stay dead.
  def handle_call({:new_group, g, _}, _, state) when is_map_key(state.closed, g),
    do: {:reply, {:error, no_group(g)}, state}

  def handle_call({:restore, g, _, _}, _, state) when is_map_key(state.closed, g),
    do: {:reply, {:error, no_group(g)}, state}

  def handle_call({:group, _, :worker, {:batch, _, _}}, _, %{batch_reload: false} = state),
    do: {:reply, {:error, %HostError{code: "incompatible core", detail: "batch-reload-v1 required"}}, state}

  # An earlier task result belongs ahead of any new inputs. Until its
  # transfer succeeds, permit only reads, resolution and destruction.
  def handle_call({:group, g, _, op}, _, state)
      when is_map_key(state.completions, g) and op not in [:live_runs, :libraries] and
             not (is_tuple(op) and elem(op, 0) == :batch and
                    elem(op, 1) in [:query, :publish, :abort, :release, :release_plan]),
      do: {:reply, {:error, %HostError{code: "refused", detail: "waiting for earlier completion"}}, state}

  def handle_call({:group, g, :worker, {:batch, op, args}}, _, state), do: batch(state, g, op, args)

  def handle_call({:group, g, _, op}, _, state)
      when is_map_key(state.reservations, g) and
             op not in [:libraries, :live_runs] and (not is_tuple(op) or elem(op, 0) != :object_by_id) and
             not (is_tuple(op) and elem(op, 0) == :settle_restored and is_tuple(elem(op, 2)) and
                    elem(elem(op, 2), 0) in [:answer, :fail]),
      do: {:reply, {:error, %HostError{code: "reload busy"}}, state}

  def handle_call({:define_object_kind, %ObjectKind{} = kind}, _from, state) do
    {reply, state} = define_kind(state, kind)
    {:reply, reply, state}
  end

  def handle_call({:group, g, :input, {:object, %ObjectKind{} = kind, id, native, opts}}, _from, state) do
    parent = opts[:parent]

    with {:ok, state} <- ok_kind(define_kind(state, kind)),
         :ok <- fresh(state, g, kind.name, id),
         {:ok, fields} <- parent_field(state, g, parent, %{"group" => g, "kind" => kind.name, "id" => id}) do
      fields = if Map.has_key?(fields, "parent"), do: fields, else: Map.delete(fields, "parent")

      case exchange(state, "object", fields) do
        {{:ok, _}, state} ->
          state = put_in(state.objects[{g, kind.name, id}], %{native: native, disposed: false})
          {:reply, {:ok, %Object{kind: kind.name, id: id, group: g}}, state}

        {error, state} ->
          {:reply, error, state}
      end
    else
      {:error, _} = error -> {:reply, error, state}
      {error, state} -> {:reply, error, state}
    end
  end

  def handle_call({:group, g, :input, {:object_by_id, kind, id}}, _from, state) do
    reply =
      if Map.has_key?(state.objects, {g, kind, id}), do: {:ok, %Object{kind: kind, id: id, group: g}}, else: :error

    {:reply, reply, state}
  end

  def handle_call({:group, g, :input, {:set_parent, object, parent}}, _from, state) do
    with {:ok, held} <- held(state, g, object),
         {:ok, fields} <- parent_field(state, g, parent, %{"group" => g, "object" => held}) do
      {reply, state} = exchange(state, "set-parent", Map.put_new(fields, "parent", nil))
      {:reply, done(reply), schedule_pump(state, g)}
    else
      error -> {:reply, error, state}
    end
  end

  def handle_call({:group, g, :input, {:target_control, action, object}}, _from, state) do
    needed = if action == "retire-target", do: :target_retirement, else: :target_holds

    with true <- Map.fetch!(state, needed), {:ok, held} <- held(state, g, object) do
      {reply, state} = exchange(state, action, %{"group" => g, "object" => held})
      {:reply, done(reply), schedule_pump(state, g)}
    else
      false ->
        feature = if needed == :target_retirement, do: "target-retirement-v1", else: "target-holds-v1"
        {:reply, {:error, %HostError{code: "incompatible core", detail: "#{feature} required"}}, state}

      error ->
        {:reply, error, state}
    end
  end

  def handle_call({:group, g, :input, {:dispose, object}}, _from, state) do
    case held(state, g, object) do
      {:ok, held} ->
        {reply, state} = exchange(state, "dispose", %{"group" => g, "object" => held})

        # Keep the Object live in the Owner until the next Pump drains disposal.
        state =
          if match?({:ok, _}, reply),
            do: update_in(state.groups[g].pending_disposals, &MapSet.put(&1, {object.kind, object.id})),
            else: state

        {:reply, done(reply), schedule_pump(state, g)}

      error ->
        {:reply, error, state}
    end
  end

  def handle_call({:new_group, name, opts}, _from, state) do
    fields = %{"group" => name, "name" => name, "trace" => Keyword.get(opts, :trace, false)}
    fields = if seed = opts[:seed], do: Map.put(fields, "seed", seed_field(seed)), else: fields

    with {:ok, clock} <- musical_clock(state, opts),
         {{:ok, _}, state} <- exchange(state, "new-group", fields) do
      state = put_in(state.groups[name], %{group_entry() | musical_clock: clock})
      {:reply, {:ok, %Group{owner: self(), name: name}}, state}
    else
      {error, %__MODULE__{} = state} -> {:reply, error, state}
      error -> {:reply, error, state}
    end
  end

  def handle_call({:define_capability, capability}, _from, state) do
    capability = Capability.resolve(capability)

    fields =
      %{"name" => capability.name, "ops" => Capability.declarations(capability)}
      |> then(&if(capability.effect || capability.coordinator, do: Map.put(&1, "segmentLifecycle", true), else: &1))
      |> then(&if(capability.release, do: Map.put(&1, "release", true), else: &1))
      # A Standard factory's Operations get the Core's own checks.
      |> then(&if(capability.standard, do: Map.put(&1, "standard", capability.standard), else: &1))
      # The Core checks a musical clock's fixed declaration (chapter 9).
      |> then(&if(capability.musical_clock, do: Map.put(&1, "musicalClock", true), else: &1))

    case exchange(state, "define-capability", fields) do
      {{:ok, _}, state} -> {:reply, :ok, put_in(state.capabilities[capability.name], capability)}
      {error, state} -> {:reply, error, state}
    end
  end

  def handle_call({:grant, name, opts}, _from, state) do
    ops = with list when is_list(list) <- Keyword.get(opts, :ops, :all), do: list
    fields = %{"capability" => name, "ops" => if(ops == :all, do: "all", else: ops)}

    with %Capability{} = capability <- state.capabilities[name],
         {:ok, coordinator} <- coordinator(capability, opts[:binding]) do
      {fields, state} = name_coordinator(state, fields, coordinator)
      {reply, state} = exchange(state, "grant", fields)

      grant =
        &%Grant{owner: self(), handle: &1["grant"], capability: name, binding: opts[:binding], coordinator: coordinator}

      {:reply, ok(reply, grant), state}
    else
      nil -> {:reply, {:error, %HostError{code: "invalid value", detail: "no Capability #{name}"}}, state}
      error -> {:reply, error, state}
    end
  end

  def handle_call({:group, g, :worker, {:load, name, source, opts}}, _from, state) do
    given = Map.new(Keyword.get(opts, :grants, %{}))

    with :ok <- own_grants(given),
         {:ok, grants} <- with_musical_clock(given, state.groups[g].musical_clock),
         {:ok, limits} <- limits(Keyword.get(opts, :limits, [])) do
      # Each public option fills one field of the generated record (ADR 0183).
      load = %Envelope.Load{
        group: g,
        name: name,
        source: source,
        grants: Map.new(grants, fn {k, %Grant{handle: h}} -> {k, h} end),
        limits: Map.merge(state.limits, limits),
        owner: if(o = opts[:owner], do: object_ref(state, g, o)),
        objects:
          if(objects = opts[:objects], do: Map.new(objects, fn {k, o} -> {to_string(k), object_ref(state, g, o)} end)),
        forbid_suspension: if(opts[:forbid_suspension], do: true)
      }

      case exchange(state, "load", json_fields(load)) do
        {{:ok, ok}, state} ->
          script = ok["script"]
          bindings = Map.new(grants, fn {k, grant} -> {{g, script, k}, grant} end)
          {:reply, {:ok, script}, %{state | bindings: Map.merge(state.bindings, bindings)}}

        {error, state} ->
          {:reply, error, state}
      end
    else
      error -> {:reply, error, state}
    end
  end

  def handle_call({:settle, ref, settlement}, _from, state) do
    case state.deferred[ref] do
      nil ->
        {:reply, {:error, :unknown_ref}, state}

      {g, _} when is_map_key(state.completions, g) ->
        {:reply, {:error, %HostError{code: "refused", detail: "waiting for earlier completion"}}, state}

      {g, _} = key ->
        case submit_completion(state, settlement_frame(state, key, settlement)) do
          {:ok, state} ->
            state = %{state | deferred: Map.delete(state.deferred, ref), calls: Map.delete(state.calls, key)}
            {:reply, :ok, schedule_pump(state, g)}

          {error, state} ->
            {:reply, error, state}
        end
    end
  end

  def handle_call({:compile_library, name, version, source, opts}, _from, state) do
    case library_declarations(state, Keyword.get(opts, :capabilities, [])) do
      {:ok, declarations} ->
        fields = %{
          "name" => name,
          "version" => version,
          "source" => source,
          "imports" => Enum.map(Keyword.get(opts, :imports, []), &identity/1),
          "declarations" => declarations
        }

        {reply, state} = exchange(state, "compile-library", fields)

        reply =
          ok(reply, fn ok ->
            %Library{name: name, version: version, identity: ok["identity"]["$bytes"], needs: plain(ok["needs"])}
          end)

        {:reply, reply, state}

      error ->
        {:reply, error, state}
    end
  end

  def handle_call({:group, g, :worker, {:add_library, %Library{} = library}}, _from, state) do
    {reply, state} = exchange(state, "add-library", %{"group" => g, "identity" => identity(library)})
    {:reply, ok(reply, fn _ -> :ok end), state}
  end

  def handle_call({:group, g, :worker, {:replace_library, %Library{} = library, opts}}, _from, state) do
    fields = %{
      "group" => g,
      "identity" => identity(library),
      "carry" => carry(opts),
      "keepMailbox" => Keyword.get(opts, :keep_mailbox, false)
    }

    {reply, state} = work(state, g, exchange(state, "replace-library", fields))
    {:reply, reply, state}
  end

  def handle_call({:group, g, :input, :libraries}, _from, state) do
    {reply, state} = exchange(state, "libraries", %{"group" => g})

    held = fn ok ->
      Enum.map(ok["libraries"], fn l -> %Library{name: l["name"], identity: l["identity"]["$bytes"]} end)
    end

    {:reply, ok(reply, held), state}
  end

  def handle_call({:group, g, :worker, {:cancel_causal_work, ids}}, _from, state) do
    cond do
      not state.causal_work ->
        {:reply, {:error, %HostError{code: "incompatible core", detail: "cancel-causal-work-v1 required"}}, state}

      not is_list(ids) or not Enum.all?(ids, &(is_binary(&1) and String.valid?(&1))) ->
        {:reply, {:error, %HostError{code: "invalid value"}}, state}

      true ->
        case exchange(state, "cancel-causal-work", %{"group" => g, "ids" => ids}) do
          {{:ok, ok}, state} ->
            {reports, state} = reports(state, g, ok)
            deadline = ok["nextDeadline"]
            state = refresh_deadline(state, g, deadline, ok["ready"])
            {:reply, {:ok, %{reports: reports, next_deadline: deadline}}, state}

          {error, state} ->
            {:reply, error, state}
        end
    end
  end

  def handle_call({:group, g, :worker, {:reload, script, source, opts}}, _from, state) do
    fields = %{
      "group" => g,
      "script" => script,
      "source" => source,
      "carry" => carry(opts),
      "keepMailbox" => Keyword.get(opts, :keep_mailbox, false)
    }

    {reply, state} = work(state, g, exchange(state, "reload", fields))
    {:reply, reply, state}
  end

  def handle_call({:group, g, :worker, {:extend, script, source}}, _from, state) do
    {reply, state} = exchange(state, "extend", %{"group" => g, "script" => script, "source" => source})
    {:reply, done(reply), state}
  end

  def handle_call({:group, g, :input, {:stop, script, reason}}, _from, state) do
    {reply, state} = exchange(state, "stop", %{"group" => g, "script" => script, "reason" => reason})
    {:reply, done(reply), schedule_pump(state, g)}
  end

  def handle_call({:group, g, :worker, :save}, _from, state) do
    {reply, state} = exchange(state, "save", %{"group" => g})
    {:reply, ok(reply, &Base.decode64!(&1["save"]["$bytes"])), state}
  end

  @mismatch %{reject: "reject", variables_only: "variables only", reload_changed: "reload changed"}

  def handle_call({:restore, name, save, opts}, _from, state) do
    fields = %{
      "group" => name,
      "name" => name,
      "save" => %{"$bytes" => Base.encode64(save)},
      "libraries" => Enum.map(Keyword.get(opts, :libraries, []), &identity/1),
      "mismatch" => Map.get(@mismatch, Keyword.get(opts, :mismatch, :reject), "reject"),
      "keepMailbox" => Keyword.get(opts, :keep_mailbox, false),
      "trace" => Keyword.get(opts, :trace, false)
    }

    case musical_clock(state, opts) do
      {:ok, clock} -> restore(state, name, fields, clock, opts)
      error -> {:reply, error, state}
    end
  end

  def handle_call({:group, g, :input, {:settle_restored, call, settlement}}, _from, state) do
    {fields, adopt} =
      case settlement do
        {:answer, value} -> {%{"answer" => encode(state, g, value)}, nil}
        {:fail, failure} -> {%{"fail" => failure(failure)}, nil}
        :reissue -> {%{"reissue" => true}, nil}
        {:adopt, ref} -> {%{"adopt" => true}, ref}
      end

    if adopt != nil and Map.has_key?(state.deferred, adopt) do
      {:reply, {:error, %HostError{code: "invalid value", detail: "ref #{inspect(adopt)} is already in use"}}, state}
    else
      case exchange(state, "settle", %{"group" => g, "call" => call, "settlement" => fields}) do
        {{:ok, _}, state} ->
          state =
            if adopt != nil,
              do: %{
                state
                | calls: Map.put(state.calls, {g, call}, {:deferred, adopt}),
                  deferred: Map.put(state.deferred, adopt, {g, call})
              },
              else: state

          state = update_in(state.groups[g].unsettled, &MapSet.delete(&1, call))
          {:reply, :ok, release_held(state, g)}

        {error, state} ->
          {:reply, error, state}
      end
    end
  rescue
    error in HostError -> {:reply, {:error, error}, state}
  end

  def handle_call({:group, g, :input, {:send, kind, to, name, args}}, from, state) do
    fields = %{"group" => g, "message" => %{"name" => name, "args" => encode(state, g, args)}}
    fields = if kind == "broadcast", do: fields, else: Map.put(fields, "to", target(state, g, to))
    queue(state, kind, g, fields, from)
  rescue
    error in HostError -> {:reply, {:error, error}, state}
  end

  # A Function Value call has the shape of a request.
  # A Decision's handle settles from its `decided` report, never from a
  # `run end`, so it waits under its own key.
  def handle_call({:group, g, :input, {:decide, to, name, args}}, _from, state) do
    fields = %{"group" => g, "message" => %{"name" => name, "args" => encode(state, g, args)}}

    fields =
      if to == :broadcast, do: Map.put(fields, "broadcast", true), else: Map.put(fields, "to", target(state, g, to))

    case exchange(state, "decide", fields) do
      {{:ok, ok}, state} ->
        delivery = ok["delivery"] || ok["broadcast"]
        id = make_ref()
        state = put_in(state.handles[id], %{group: g, delivery: delivery, result: nil, awaiters: %{}})
        state = put_in(state.waiters[{g, {:decided, delivery}}], {:handle, id})
        pending = %NorthTalk.Pending{owner: self(), group: g, delivery: delivery, id: id}
        {:reply, {:ok, pending}, schedule_pump(state, g)}

      {error, state} ->
        {:reply, error, state}
    end
  rescue
    error in HostError -> {:reply, {:error, error}, state}
  end

  def handle_call({:group, g, :input, {:call, fun, args}}, from, state) do
    fields = %{"group" => g, "fn" => encode(state, g, fun), "args" => encode(state, g, args)}
    queue(state, "call", g, fields, from)
  rescue
    error in HostError -> {:reply, {:error, error}, state}
  end

  # The Host Shape check (ADR 0176): pure, uncharged, no Group needed. A
  # Group, when given, resolves its Host Objects and Function Values.
  def handle_call({:group, g, :worker, {:explain, value, shape}}, _from, state),
    do: explain(state, g, value, shape)

  def handle_call({:explain, value, shape}, _from, state),
    do: explain(state, nil, value, shape)

  def handle_call({:group, g, :worker, :live_runs}, _from, state) do
    if state.live_runs do
      {reply, state} = exchange(state, "live-runs", json_fields(%Envelope.LiveRuns{group: g}))
      {:reply, ok(reply, &live_runs/1), state}
    else
      {:reply, {:error, %HostError{code: "incompatible core", detail: "live-runs-v1 required"}}, state}
    end
  end

  def handle_call({:group, g, :worker, {:pump, opts}}, _from, state) do
    {reply, state} = pump(state, g, now(state, opts), fuel(state, opts))
    {:reply, reply, state}
  end

  # A combined call: admit once, then Pump once, in one exchange. Each kind
  # is built as its ordinary message would be.
  def handle_call({:group, g, :worker, {:pumped, kind, input, opts}}, _from, state) do
    fields =
      case input do
        {to, name, args} ->
          %{"to" => target(state, g, to), "message" => %{"name" => name, "args" => encode(state, g, args)}}

        {fun, args} ->
          %{"fn" => encode(state, g, fun), "args" => encode(state, g, args)}
      end

    {reply, state} = combined(state, kind, g, fields, opts)
    {:reply, reply, state}
  rescue
    error in HostError -> {:reply, {:error, error}, state}
  end

  def handle_call({:await, %NorthTalk.Pending{id: id}, timeout}, from, state) do
    case state.handles[id] do
      nil ->
        {:reply, {:error, released(id)}, state}

      %{result: nil} ->
        tref = make_ref()
        if timeout != :infinity, do: Process.send_after(self(), {:await_timeout, id, tref}, timeout)
        {:noreply, put_in(state.handles[id].awaiters[tref], from)}

      %{result: result} ->
        {:reply, result, state}
    end
  end

  # Releasing discards the retained result and fails the awaiters; the
  # request itself carries on.
  def handle_call({:release_pending, %NorthTalk.Pending{id: id}}, _from, state) do
    case Map.pop(state.handles, id) do
      {nil, _} ->
        {:reply, :ok, state}

      {h, handles} ->
        for {_, from} <- h.awaiters, do: GenServer.reply(from, {:error, released(id)})
        waiters = Map.reject(state.waiters, &match?({_, {:handle, ^id}}, &1))
        {:reply, :ok, %{state | handles: handles, waiters: waiters}}
    end
  end

  defp close_group(state, g) do
    {group, groups} = Map.pop!(state.groups, g)
    if group.timer, do: Process.cancel_timer(group.timer)
    :ets.match_delete(state.functions, {:_, g, :_})
    state = abandon(state, g, for({{^g, id}, _} <- state.calls, do: id))

    state = forget_group_keys(state, g)
    closed = %HostError{code: "group closed", detail: g}
    state = fail_group_waiters(state, g, closed)
    {mine, handles} = Map.split_with(state.handles, fn {_, h} -> h.group == g end)
    for {_, h} <- mine, {_, from} <- h.awaiters, do: GenServer.reply(from, {:error, closed})

    {:reply, :ok,
     %{
       state
       | groups: groups,
         handles: handles,
         closed: Map.put(state.closed, g, true),
         completions: Map.delete(state.completions, g),
         reservations: Map.delete(state.reservations, g)
     }}
  end

  # Each call is a complete exchange. The owner records the reservation
  # before replying and never monitors the lifetime of the coordinating caller.
  defp batch(state, g, op, _) when op in [:preflight, :prepare] and is_map_key(state.reservations, g),
    do: {:reply, {:error, %HostError{code: "reload busy"}}, state}

  defp batch(state, g, :preflight, candidates) when is_list(candidates) do
    if Enum.all?(candidates, &match?(%{name: n, source: s} when is_binary(n) and is_binary(s), &1)) do
      rows =
        for %{name: name, source: source} <- candidates,
            do: json_fields(%Envelope.ReloadCandidate{name: name, source: source})

      batch_exchange(state, g, "preflight-reload", %Envelope.PreflightReload{group: g, candidates: rows})
    else
      invalid_reload(state)
    end
  end

  defp batch(state, g, :prepare, {plan, id}) when is_binary(id) and id != "" do
    batch_exchange(state, g, "prepare-reload", %Envelope.PrepareReload{group: g, plan: plan.token, attempt: id})
  end

  defp batch(state, g, :query, id) when is_binary(id),
    do: batch_exchange(state, g, "reload-attempt", %Envelope.ReloadAttempt{group: g, attempt: id})

  defp batch(state, g, :release, id) when is_binary(id),
    do: batch_exchange(state, g, "release-reload-attempt", %Envelope.ReleaseReloadAttempt{group: g, attempt: id})

  defp batch(state, g, :release_plan, token) when is_binary(token),
    do: batch_exchange(state, g, "release-reload-plan", %Envelope.ReleaseReloadPlan{group: g, plan: token})

  defp batch(state, g, :publish, prepared),
    do: batch_exchange(state, g, "publish-reload", %Envelope.PublishReload{group: g, handle: prepared.token})

  defp batch(state, g, :abort, prepared),
    do: batch_exchange(state, g, "abort-reload", %Envelope.AbortReload{group: g, handle: prepared.token})

  defp batch(state, _, _, _), do: invalid_reload(state)
  defp invalid_reload(state), do: {:reply, {:error, %HostError{code: "invalid value"}}, state}

  defp batch_exchange(state, g, m, request) do
    case exchange(state, m, json_fields(request)) do
      {{:ok, ok}, state} ->
        result = view(Envelope.ReloadResult, ok)
        batch_result(state, %Group{owner: self(), name: g}, request, result)

      {error, state} ->
        {:reply, error, state}
    end
  end

  defp review(state, result) do
    case plain(result.evidence) do
      %{"findings" => findings, "changes" => changes} when is_list(findings) and is_list(changes) ->
        %{findings: findings, changes: changes}

      _ ->
        lost(state, :invalid_reload_evidence)
    end
  end

  defp batch_result(state, group, %Envelope.PreflightReload{}, %{status: "ready", plan: token} = result)
       when is_binary(token) and token != "" do
    plan = %NorthTalk.ReloadPlan{group: group, token: token}
    {:reply, {:ok, Map.merge(review(state, result), %{status: :ready, plan: plan})}, state}
  end

  defp batch_result(state, _, %Envelope.PreflightReload{}, %{status: "refused"} = result),
    do: {:reply, {:ok, Map.put(review(state, result), :status, :refused)}, state}

  defp batch_result(state, group, %Envelope.PrepareReload{plan: plan}, %{status: "stale"} = result) do
    stale = Map.put(review(state, result), :status, :stale)
    {:reply, {:ok, stale}, discard_plan(state, group.name, plan)}
  end

  defp batch_result(
         state,
         group,
         %Envelope.PrepareReload{attempt: id, plan: plan},
         %{status: "prepared", handle: token, carried: rows} = result
       )
       when is_binary(token) and token != "" and is_list(rows) do
    evidence = review(state, result)

    carried =
      for row <- rows do
        b = view(Envelope.ReloadBinding, row)
        %{script: b.script, variable: b.variable, value: decode(state, group.name, b.value)}
      end

    prepared =
      struct!(
        NorthTalk.PreparedReload,
        Map.merge(evidence, %{group: group, token: token, attempt_id: id, carried: carried})
      )

    state = put_in(state.reservations[group.name], %{prepared: prepared, plan: plan})
    {:reply, {:ok, prepared}, state}
  end

  defp batch_result(state, group, %Envelope.ReloadAttempt{attempt: id}, %{status: "prepared", handle: token}) do
    case state.reservations[group.name] do
      %{prepared: %{attempt_id: ^id, token: ^token} = prepared} -> {:reply, {:ok, prepared}, state}
      _ -> lost(state, :invalid_reload_handle)
    end
  end

  defp batch_result(
         state,
         group,
         %module{} = request,
         %{status: "published", changed: changed, reports: reports} = result
       )
       when module in [Envelope.PublishReload, Envelope.ReloadAttempt] and is_list(changed) and is_list(reports) and
              length(changed) == length(reports) do
    outcome = %{status: :published, changed: changed, reports: plain(reports)}
    {:reply, {:ok, outcome}, resolved(state, group.name, request, result.status)}
  end

  defp batch_result(state, group, %module{} = request, %{status: "aborted"})
       when module in [Envelope.AbortReload, Envelope.ReloadAttempt] do
    {:reply, {:ok, %{status: :aborted}}, resolved(state, group.name, request, "aborted")}
  end

  defp batch_result(state, _, %module{}, %{status: "released"})
       when module in [Envelope.ReleaseReloadAttempt, Envelope.ReleaseReloadPlan], do: {:reply, :ok, state}

  defp batch_result(state, _, _, _), do: lost(state, :invalid_reload_reply)

  # An old terminal decision can be queried or repeated during a later
  # reservation. Only the matching decision resumes this Group.
  defp resolved(state, g, request, status) do
    reservation = state.reservations[g]

    if reservation && matches_attempt?(request, reservation.prepared) do
      state = %{state | reservations: Map.delete(state.reservations, g)}
      state = if status == "published", do: discard_plan(state, g, reservation.plan), else: state

      cond do
        state.completions[g] -> flush_completions(state, g, state.completions[g])
        state.groups[g].wake -> schedule_pump(put_in(state.groups[g].wake, false), g)
        true -> state
      end
    else
      state
    end
  end

  defp matches_attempt?(%Envelope.ReloadAttempt{attempt: id}, prepared), do: id == prepared.attempt_id
  defp matches_attempt?(%{handle: token}, prepared), do: token == prepared.token

  # A separate, fallible plan release must never veto a committed decision.
  defp discard_plan(state, g, token) do
    send(self(), {:discard_plan, g, token})
    state
  end

  defp explain(state, g, value, shape) do
    fields =
      case g do
        nil -> %{"value" => Value.encode(value)}
        g -> %{"group" => g, "value" => encode(state, g, value)}
      end

    case exchange(state, "explain", Map.put(fields, "shape", shape)) do
      {{:ok, ok}, state} -> {:reply, {:ok, decode(state, g, ok["value"])}, state}
      {error, state} -> {:reply, error, state}
    end
  rescue
    error in HostError -> {:reply, {:error, error}, state}
  end

  # A request sent for a handle waits as a `request_pump` one does, and its
  # caller gets the `Pending` at once.
  defp queue(state, :handle, g, fields, _from) do
    case exchange(state, "request", fields) do
      {{:ok, ok}, state} ->
        delivery = ok["delivery"]
        id = make_ref()
        state = put_in(state.handles[id], %{group: g, delivery: delivery, result: nil, awaiters: %{}})
        state = put_in(state.waiters[{g, delivery}], {:handle, id})
        pending = %NorthTalk.Pending{owner: self(), group: g, delivery: delivery, id: id}
        {:reply, {:ok, pending}, schedule_pump(state, g)}

      {error, state} ->
        {:reply, error, state}
    end
  end

  defp queue(state, kind, g, fields, from) do
    case exchange(state, kind, fields) do
      {{:ok, ok}, state} ->
        # A Broadcast's id is its own; each recipient gets a delivery id.
        delivery = ok["delivery"] || ok["broadcast"]

        waits? = kind not in ["deliver", "broadcast"]
        state = if waits?, do: put_in(state.waiters[{g, delivery}], from), else: state
        state = schedule_pump(state, g)
        if waits?, do: {:noreply, state}, else: {:reply, {:ok, delivery}, state}

      {error, state} ->
        {:reply, error, state}
    end
  end

  @impl true
  # A cancelled timer may already have delivered its message.
  def handle_info({:timeout, ref, {:pump, g}}, state) do
    case state.groups[g] do
      %{timer: ^ref} -> handle_info({:pump, g}, state)
      _ -> {:noreply, state}
    end
  end

  def handle_info({:pump, g}, state) when not is_map_key(state.groups, g), do: {:noreply, state}

  def handle_info({:discard_plan, g, token}, state) when is_map_key(state.groups, g) do
    {:reply, _, state} = batch(state, g, :release_plan, token)
    {:noreply, state}
  end

  def handle_info({:pump, g}, state) when is_map_key(state.reservations, g) or is_map_key(state.completions, g) do
    {:noreply, update_in(state.groups[g], &%{&1 | queued: false, timer: nil, wake: true})}
  end

  def handle_info({:pump, g}, state) do
    state = update_in(state.groups[g], &%{&1 | queued: false, timer: nil, unsettled: MapSet.new()})

    case pump(state, g, Clock.format(Clock.now(state.clock)), fuel(state, [])) do
      {{:ok, _}, state} -> {:noreply, state}
      {{:error, error}, state} -> {:noreply, fail_group_waiters(state, g, error)}
    end
  end

  # A suspending callback's Task finished.
  def handle_info({monitor, result}, %{monitors: monitors} = state) when is_map_key(monitors, monitor) do
    Process.demonitor(monitor, [:flush])
    {key, state} = forget_task(state, monitor)

    state =
      case result do
        {:defer, ref} ->
          if Map.has_key?(state.deferred, ref),
            do: settle_call(state, key, {:fail, host_failure("deferred ref #{inspect(ref)} is already in use")}),
            else: %{
              state
              | calls: Map.put(state.calls, key, {:deferred, ref}),
                deferred: Map.put(state.deferred, ref, key)
            }

        {:ok, value} ->
          settle_call(state, key, {:answer, value})

        {:error, failure} ->
          settle_call(state, key, {:fail, failure})

        other ->
          settle_call(state, key, {:fail, host_failure("unexpected result #{inspect(other)}")})
      end

    {:noreply, state}
  end

  def handle_info({:DOWN, monitor, :process, _, reason}, %{monitors: monitors} = state)
      when is_map_key(monitors, monitor) do
    {key, state} = forget_task(state, monitor)
    {:noreply, settle_call(state, key, {:fail, host_failure(Exception.format_exit(reason))})}
  end

  # The handle may have been released, completed or closed meanwhile.
  def handle_info({:await_timeout, id, tref}, state) do
    with %{awaiters: %{^tref => from} = awaiters} = h <- state.handles[id] do
      GenServer.reply(from, {:error, %HostError{code: "timeout", detail: "the request is still running"}})
      {:noreply, put_in(state.handles[id], %{h | awaiters: Map.delete(awaiters, tref)})}
    else
      _ -> {:noreply, state}
    end
  end

  def handle_info(_, state), do: {:noreply, state}

  defp forget_task(state, monitor) do
    {key, monitors} = Map.pop(state.monitors, monitor)
    {key, %{state | monitors: monitors, calls: Map.delete(state.calls, key)}}
  end

  # A task result already belongs to the owner. If a frame is refused,
  # retain the encoded completion and retry in order, even on manual drive.
  defp settle_call(state, {g, _} = key, settlement) do
    frame = settlement_frame(state, key, settlement)

    case state.completions[g] do
      nil ->
        flush_completions(state, g, [frame])

      pending ->
        put_in(state.completions[g], pending ++ [frame])
    end
  end

  defp settlement_frame(state, {g, call}, settlement) do
    fields =
      case settlement do
        {:answer, value} -> %{"value" => encode(state, g, value)}
        {:fail, failure} -> %{"error" => failure(failure)}
      end

    {Atom.to_string(elem(settlement, 0)), Map.merge(fields, %{"group" => g, "call" => call})}
  rescue
    error in HostError ->
      {"fail", %{"group" => g, "call" => call, "error" => failure(host_failure(error.detail))}}
  end

  defp submit_completion(state, {m, fields}) do
    case exchange(state, m, fields) do
      {{:error, %HostError{code: "unknown call"}}, state} -> {:ok, state}
      {reply, state} -> {done(reply), state}
    end
  end

  # A reservation can hold a completion until the decision frees capacity.
  # Do not poll a reserved Group or retry a permanent Host refusal.
  defp flush_completions(state, g, []) do
    state = %{state | completions: Map.delete(state.completions, g)}
    schedule_pump(put_in(state.groups[g].wake, false), g)
  end

  defp flush_completions(state, g, [{_, fields} = first | rest] = pending) do
    case submit_completion(state, first) do
      {:ok, state} ->
        flush_completions(state, g, rest)

      {{:error, %HostError{code: code}}, state}
      when is_map_key(state.reservations, g) and code in ["reload busy", "refused", "out of memory"] ->
        put_in(state.completions[g], pending)

      {{:error, error}, state} ->
        # An invalid result must not strand its caller. Try one small Host
        # failure, then let the Group progress even if the call is gone.
        fallback = settlement_frame(state, {g, fields["call"]}, {:fail, host_failure(Exception.message(error))})
        {_, state} = submit_completion(state, fallback)
        flush_completions(state, g, rest)
    end
  end

  # The Core abandoned these calls: their work stops, and any settlement
  # still to come is refused as an unknown ref.
  defp abandon(state, g, ids) do
    Enum.reduce(ids, state, fn id, state ->
      case Map.pop(state.calls, {g, id}) do
        {{:task, pid, monitor}, calls} ->
          Process.demonitor(monitor, [:flush])
          Process.exit(pid, :kill)
          %{state | calls: calls, monitors: Map.delete(state.monitors, monitor)}

        {{:deferred, ref}, calls} ->
          %{state | calls: calls, deferred: Map.delete(state.deferred, ref)}

        {nil, _} ->
          state
      end
    end)
  end

  defp own_grants(grants) do
    me = self()

    Enum.find_value(grants, :ok, fn
      {name, %Grant{owner: ^me}} when is_binary(name) ->
        nil

      {name, grant} ->
        {:error,
         %HostError{code: "invalid value", detail: "#{inspect(name)}: #{inspect(grant)} is not a Grant of this owner"}}
    end)
  end

  # One Pump, its reports, and the next Pump it calls for when driving
  # automatically: at once if it was sliced, otherwise at its next deadline.
  defp pump(state, g, now, fuel) do
    {pending, state} = drain_disposals(state, g)

    case exchange(state, "pump", Map.merge(%{"group" => g, "now" => now}, fuel)) do
      {{:ok, ok}, state} -> pumped(state, g, ok)
      {error, state} -> {error, restore_disposals(state, g, pending)}
    end
  end

  defp pumped(state, g, ok) do
    state = update_in(state.groups[g], &%{&1 | unsettled: MapSet.new()})
    {reports, state} = reports(state, g, ok)

    state =
      cond do
        state.drive != :auto -> state
        ok["state"] == "sliced" -> schedule_pump(state, g)
        deadline = ok["nextDeadline"] -> schedule_at(state, g, Clock.parse(deadline))
        true -> state
      end

    result = %{
      state: ok["state"],
      next_deadline: ok["nextDeadline"],
      fuel_used: ok["fuelUsed"],
      reports: reports
    }

    {{:ok, result}, state}
  end

  # A Pump's Fuel Slice, per Script, and the Group's Fuel Cap, across all its
  # Scripts. Each falls back to the owner's; a cap of 0 means none, and is
  # left out.
  defp fuel(state, opts) do
    slice = Keyword.get(opts, :fuel_slice, state.fuel_slice)

    case Keyword.get(opts, :fuel_cap, state.fuel_cap) do
      0 -> %{"fuelSlice" => slice}
      cap -> %{"fuelSlice" => slice, "fuelCap" => cap}
    end
  end

  defp now(state, opts),
    do: if(dt = opts[:now], do: Clock.format(dt), else: Clock.format(Clock.now(state.clock)))

  # Unsupported guests are refused before admission, with no two-call
  # fallback. An admission refusal has no handle and no Pump; a Pump refusal
  # keeps the handle and leaves the input queued.
  defp combined(%{request_pump: false} = state, _kind, _g, _fields, _opts),
    do: {{:error, %HostError{code: "invalid value", detail: "talk.wasm lacks #{Binary.feature()}"}}, state}

  defp combined(%{token: token} = state, _kind, _g, _fields, _opts) when token >= 18_446_744_073_709_551_615,
    do: {{:error, %HostError{code: "invalid value", detail: "correlation tokens are exhausted"}}, state}

  defp combined(state, kind, g, fields, opts) do
    token = state.token + 1
    ref = state.ref + 1

    frame =
      fields
      |> Map.merge(%{"m" => kind, "ref" => ref, "group" => g, "token" => token, "now" => now(state, opts)})
      |> Map.merge(fuel(state, opts))

    bin = Binary.encode(frame)
    state = %{state | ref: ref, token: token}
    {pending, state} = drain_disposals(state, g)

    case exchange_frame(state, {:binary, bin}, g, ref, false) do
      {{:binary, reply}, state} -> pumped_reply(state, g, token, reply, pending)
      {{:ok, ok}, state} -> lost(state, {:invalid_reply, plain(ok)})
      {error, state} -> {error, restore_disposals(state, g, pending)}
    end
  end

  defp pumped_reply(state, g, token, reply, pending) do
    delivery = reply["delivery"]

    cond do
      is_binary(delivery) and reply["token"] == token ->
        id = make_ref()
        state = put_in(state.handles[id], %{group: g, delivery: delivery, result: nil, awaiters: %{}})
        state = put_in(state.waiters[{g, delivery}], {:handle, id})

        {pump, state} =
          if ok = reply["ok"] do
            pumped(state, g, ok)
          else
            state = state |> restore_disposals(g, pending) |> abandon(g, reply["abandoned"] || [])
            {{:error, error(reply["err"])}, schedule_pump(state, g)}
          end

        pending = %NorthTalk.Pending{owner: self(), group: g, delivery: delivery, id: id}
        {{:ok, %NorthTalk.Pumped{pending: pending, pump: pump}}, state}

      delivery == nil and reply["err"] != nil ->
        state = state |> restore_disposals(g, pending) |> abandon(g, reply["abandoned"] || [])
        {{:error, error(reply["err"])}, state}

      true ->
        lost(state, {:invalid_reply, plain(reply)})
    end
  end

  # The final reply of a Pump, Reload or Library replacement: the calls the
  # Core abandoned, then its reports, in order.
  defp reports(state, g, ok) do
    reports = decode_reports(state, g, ok)
    state = abandon(state, g, ok["abandoned"] || [])
    state = settle_all(state, g, reports)
    {Enum.map(reports, &elem(&1, 0)), state}
  end

  # Validate the whole batch before forwarding any Report or settling a waiter.
  defp decode_reports(state, g, ok) do
    reports = Enum.map(ok["reports"] || [], &report(state, g, &1))
    Enum.reduce(reports, MapSet.new(), &check_drain(state, &1, &2))
    reports
  end

  defp check_drain(state, {%{"kind" => "broadcast drained"} = r, _, _}, seen) do
    ids = r["recipients"]
    unless is_list(ids), do: lost(state, :invalid_broadcast_recipients)
    seen = drain_id(state, seen, r["broadcast"], ~r/\Ab[1-9][0-9]*\z/)
    Enum.reduce(ids, seen, &drain_id(state, &2, &1, ~r/\Ad[1-9][0-9]*\z/))
  end

  defp check_drain(_state, _report, seen), do: seen

  defp drain_id(state, seen, id, pattern) do
    unless is_binary(id) and Regex.match?(pattern, id) and not MapSet.member?(seen, id),
      do: lost(state, :invalid_broadcast_drain_id)

    MapSet.put(seen, id)
  end

  # A Reload or Library replacement ends Runs, whose reports settle waiting
  # requests; the reloaded code takes new messages at once.
  defp work(_state, g, {{:ok, ok}, state}) do
    {reports, state} = reports(state, g, ok)
    {{:ok, reports}, schedule_pump(state, g)}
  end

  defp work(_state, _g, {error, state}), do: {error, state}

  defp carry(opts) do
    case Keyword.get(opts, :variables, :carry) do
      :carry -> "carry variables"
      :reset -> "reset variables"
    end
  end

  defp group_entry,
    do: %{
      wake: false,
      timer: nil,
      queued: false,
      unsettled: MapSet.new(),
      pending_disposals: MapSet.new(),
      musical_clock: nil
    }

  defp drain_disposals(state, g) do
    pending = state.groups[g].pending_disposals

    if MapSet.size(pending) == 0 do
      {pending, state}
    else
      objects =
        Enum.reduce(pending, state.objects, fn {kind, id}, objects ->
          update_in(objects[{g, kind, id}], &%{&1 | disposed: true})
        end)

      state = %{state | objects: objects}
      {pending, put_in(state.groups[g].pending_disposals, MapSet.new())}
    end
  end

  defp restore_disposals(state, g, pending) do
    if MapSet.size(pending) == 0 do
      state
    else
      objects =
        Enum.reduce(pending, state.objects, fn {kind, id}, objects ->
          update_in(objects[{g, kind, id}], &%{&1 | disposed: false})
        end)

      state = %{state | objects: objects}
      update_in(state.groups[g].pending_disposals, &MapSet.union(&1, pending))
    end
  end

  # The Group's musical clock: a Grant of this owner's musical clock
  # Capability with `wait` granted, or nil (chapter 9, The musical clock).
  defp musical_clock(state, opts) do
    me = self()

    case opts[:musical_clock] do
      nil ->
        {:ok, nil}

      %Grant{owner: ^me, capability: name} = grant ->
        case state.capabilities[name] do
          %Capability{musical_clock: true} ->
            {:ok, grant}

          _ ->
            {:error, %HostError{code: "invalid value", detail: "a musical clock comes from Capability.musical_clock/2"}}
        end

      other ->
        {:error,
         %HostError{code: "invalid value", detail: "#{inspect(other)} is not a musical clock Grant of this owner"}}
    end
  end

  # A Script's Grants with the Group's musical clock under its reserved
  # name, which the Host's own Grants can't use.
  defp with_musical_clock(given, _clock) when is_map_key(given, @musical_clock),
    do: {:error, %HostError{code: "invalid value", detail: "#{inspect(@musical_clock)} is a reserved Grant name"}}

  defp with_musical_clock(given, nil), do: {:ok, given}
  defp with_musical_clock(given, clock), do: {:ok, Map.put(given, @musical_clock, clock)}

  # A restored Group isn't pumped automatically until every pending call is
  # settled, since its first Pump fails each one still unsettled.
  defp release_held(state, g) do
    if MapSet.size(state.groups[g].unsettled) == 0, do: schedule_pump(state, g), else: state
  end

  defp pending_call(state, g, p) do
    %NorthTalk.PendingCall{
      call: p["call"],
      script: p["script"],
      grant: p["grant"],
      operation: p["operation"],
      args: decode(state, g, p["args"])
    }
  end

  # A report without `climbed`, which only says whether its Request waits on.
  defp report(state, g, r) do
    plain = r |> plain() |> Map.delete("climbed")

    value =
      case r["result"] do
        nil -> nil
        v -> decode(state, g, v)
      end

    {plain, value, r["climbed"] == true}
  end

  # A Request whose message passed every Handler on its Message Path ends
  # `unhandled`, reported beside the last Run's `run end`.
  defp settle_all(state, g, reports) do
    unhandled = for {%{"kind" => "unhandled", "delivery" => d}, _, _} <- reports, d != nil, into: MapSet.new(), do: d
    Enum.reduce(reports, state, &settle(&2, g, &1, unhandled))
  end

  defp settle(state, g, {report, value, climbed?}, unhandled) do
    if pid = state.reports_to, do: send(pid, {:north_talk, %Group{owner: self(), name: g}, report})
    delivery = report["delivery"]

    case report["kind"] do
      # Its message went on up the Message Path: the asker still waits.
      "run end" when climbed? ->
        state

      "run end" ->
        if MapSet.member?(unhandled, delivery),
          do: reply(state, g, delivery, {:error, unhandled(report)}),
          else: reply(state, g, delivery, outcome(report, value))

      "decided" ->
        reply(state, g, {:decided, report["broadcast"] || delivery}, {:ok, Verdict.new(report)})

      "unhandled" when delivery != nil ->
        reply(state, g, delivery, {:error, unhandled(report)})

      # A Delivery, Request or Decision whose Target was retired before it
      # drained (Target Retirement).
      "host error" when delivery != nil ->
        error = {:error, %HostError{code: report["code"], detail: report["detail"]}}
        state |> reply(g, delivery, error) |> reply(g, {:decided, delivery}, error)

      # A stopped or reloaded Script's Runs end with no `run end`, and the
      # messages in its mailbox are dropped.
      "run discarded" ->
        reply(state, g, report["rootDelivery"], {:error, discarded(report, report["rootDelivery"])})

      "stop" ->
        Enum.reduce(report["droppedMessages"] || [], state, &reply(&2, g, &1, {:error, discarded(report, &1)}))

      _ ->
        state
    end
  end

  defp reply(state, g, delivery, reply) do
    case Map.pop(state.waiters, {g, delivery}) do
      {nil, _} ->
        state

      {{:handle, id}, waiters} ->
        complete(%{state | waiters: waiters}, id, reply)

      {from, waiters} ->
        GenServer.reply(from, reply)
        %{state | waiters: waiters}
    end
  end

  defp unhandled(report),
    do: %ScriptError{
      outcome: "unhandled",
      error: %{"code" => "unhandled"},
      delivery: report["delivery"],
      report: report
    }

  defp discarded(report, delivery),
    do: %ScriptError{outcome: "discarded", error: %{"code" => report["reason"]}, delivery: delivery, report: report}

  defp outcome(%{"outcome" => "completed"} = report, value),
    do: {:ok, %Result{value: value, delivery: report["delivery"], report: report}}

  defp outcome(report, _),
    do:
      {:error,
       %ScriptError{outcome: report["outcome"], error: report["error"], delivery: report["delivery"], report: report}}

  defp schedule_pump(%{drive: :auto} = state, g) do
    case state.groups[g] do
      nil ->
        state

      _ when is_map_key(state.reservations, g) ->
        put_in(state.groups[g].wake, true)

      %{queued: true} ->
        state

      group ->
        if MapSet.size(group.unsettled) > 0 do
          state
        else
          if group.timer, do: Process.cancel_timer(group.timer)
          send(self(), {:pump, g})
          put_in(state.groups[g], %{group | queued: true, timer: nil})
        end
    end
  end

  defp schedule_pump(state, _), do: state

  defp refresh_deadline(%{drive: :auto} = state, g, deadline, ready) do
    group = state.groups[g]

    cond do
      group.queued ->
        state

      ready ->
        schedule_pump(state, g)

      deadline ->
        schedule_at(state, g, Clock.parse(deadline))

      true ->
        if group.timer, do: Process.cancel_timer(group.timer)
        put_in(state.groups[g].timer, nil)
    end
  end

  defp refresh_deadline(state, _, _, _), do: state

  defp schedule_at(state, g, at) do
    group = state.groups[g]
    if group.timer, do: Process.cancel_timer(group.timer)
    delay = max(0, div(at - Clock.now(state.clock) + 999, 1000))
    put_in(state.groups[g], %{group | timer: :erlang.start_timer(delay, self(), {:pump, g})})
  end

  # A generated record's JSON layout: each set field under its wire name.
  # `exchange/3` adds `m` and `ref`.
  defp json_fields(%module{} = record) do
    for %{key: key, name: name} <- module.fields(),
        (value = Map.fetch!(record, key)) != nil,
        into: %{},
        do: {name, value}
  end

  defp live_runs(reply) do
    for row <- view(Envelope.LiveRunList, reply).runs do
      run = view(Envelope.LiveRun, row)
      %{run | target: if(run.target, do: List.to_tuple(run.target))}
    end
  end

  defp view(module, value) do
    for %{key: key, name: name} <- module.fields(), into: %{}, do: {key, value[name]}
  end

  # One complete exchange: the message, then every need the Core replies
  # with, answered under the same ref, until the final reply.
  defp exchange(state, m, fields) do
    state = %{state | ref: state.ref + 1}
    exchange_frame(state, Map.merge(fields, %{"m" => m, "ref" => state.ref}), fields["group"], state.ref, false)
  end

  # A refused interim answer leaves the Core mid-exchange, so the instance is
  # lost; a refused opening frame never reached the Core. Inputs admitted
  # while a need is outstanding take later refs, so the exchange keeps its own.
  defp exchange_frame(state, message, g, ref, interim?) do
    frame = with {:binary, bin} <- message, do: bin, else: (_ -> Jason.encode!(message))

    case Transport.exchange(state.transport, frame) do
      {:ok, reply} ->
        {binary?, reply} = read_reply(state, reply)

        cond do
          # A refused binary frame changed nothing, so the instance carries on.
          not interim? and match?({:binary, _}, message) and reply["ref"] == 0 and
              reply["err"]["kind"] == "protocol error" ->
            {{:error, %HostError{code: "protocol error", detail: reply["err"]["detail"]}}, state}

          reply["ref"] != ref ->
            lost(state, {:invalid_reply, plain(reply)})

          binary? and not state.callbacks and reply["need"] != nil ->
            lost(state, {:invalid_reply, "unnegotiated binary callback"})

          need = reply["need"] ->
            {answer, state} = answer(state, g, plain(need), need["args"])

            answer =
              if binary?,
                do: {:binary, Binary.encode_answer(answer, ref, g)},
                else: Map.merge(answer, %{"ref" => ref, "group" => g})

            exchange_frame(state, answer, g, ref, true)

          # A final reply in the binary envelope, which the caller reads.
          binary? ->
            {{:binary, reply}, state}

          ok = reply["ok"] ->
            {{:ok, ok}, state}

          err = reply["err"] ->
            {{:error, error(err)}, state}

          true ->
            lost(state, {:invalid_reply, plain(reply)})
        end

      {:refused, reason} when interim? ->
        lost(state, {:interim_answer_refused, reason})

      {:refused, reason} ->
        {{:error, %HostError{code: "refused", detail: inspect(reason)}}, state}

      {:error, reason} ->
        lost(state, reason)
    end
  end

  defp read_reply(state, reply) do
    if Binary.binary?(reply) do
      try do
        {true, Binary.decode(reply)}
      rescue
        error in HostError -> lost(state, {:invalid_reply, error.detail})
      end
    else
      {false, Jason.decode!(reply, objects: :ordered_objects, floats: :decimals)}
    end
  end

  defp answer(state, g, %{"m" => "op"} = need, args) do
    {result, state} = operation(state, g, need, args)
    {Map.merge(%{"m" => "op-result", "charged" => 0}, result), state}
  end

  defp answer(state, g, %{"m" => "effect"} = need, _args) do
    {result, state} = effect(state, g, need)
    {Map.put(result, "m", "effect-result"), state}
  end

  defp answer(state, g, %{"m" => "release"} = need, _args),
    do: {%{"m" => "release-result"}, release(state, g, need)}

  defp answer(state, g, %{"m" => "resolve"} = need, _args) do
    grants = Enum.map(need["grants"] || [], fn [script, name] -> {script, name, rebind(state, script, name)} end)
    bindings = for {script, name, %Grant{} = grant} <- grants, into: %{}, do: {{g, script, name}, grant}

    objects = Enum.map(need["objects"] || [], fn [kind, id] -> {kind, id, resolve_object(state, kind, id)} end)
    live = for {kind, id, {:ok, native}} <- objects, into: %{}, do: {{g, kind, id}, %{native: native, disposed: false}}

    answer = %{
      "m" => "resolve-result",
      "grants" => Enum.map(grants, fn {_, _, grant} -> grant && grant.handle end),
      "objects" => Enum.map(objects, &match?({_, _, {:ok, _}}, &1))
    }

    {answer, %{state | bindings: Map.merge(state.bindings, bindings), objects: Map.merge(state.objects, live)}}
  end

  defp answer(state, g, %{"m" => "prop"} = need, _args) do
    {result, state} = property(state, g, need)
    {Map.put(result, "m", "prop-result"), state}
  end

  defp answer(state, _g, need, _args), do: {%{"m" => "#{need["m"]}-result"}, state}

  defp restore(state, name, fields, clock, opts) do
    state = %{
      state
      | restoring: Keyword.get(opts, :grants, %{}),
        restoring_clock: clock,
        resolving: opts[:resolve_object]
    }

    {reply, state} = exchange(state, "restore", fields)
    state = %{state | restoring: nil, restoring_clock: nil, resolving: nil}

    case reply do
      {:ok, ok} ->
        pending = Enum.map(ok["pending"], &pending_call(state, name, &1))
        entry = %{group_entry() | unsettled: MapSet.new(pending, & &1.call), musical_clock: clock}
        state = put_in(state.groups[name], entry)
        state = settle_all(state, name, decode_reports(state, name, ok))

        restored = %Restored{
          group: %Group{owner: self(), name: name},
          variables_only: ok["variablesOnly"],
          reloaded: plain(ok["reloaded"] || []),
          pending: pending,
          disposed: plain(ok["disposed"]),
          discarded_runs: plain(ok["discardedRuns"]),
          dropped_messages: plain(ok["droppedMessages"]),
          abandoned_calls: plain(ok["abandonedCalls"])
        }

        {:reply, {:ok, restored}, release_held(state, name)}

      error ->
        # Bindings and Host Objects the resolve recorded belong to no Group.
        {:reply, error, forget_group_keys(state, name)}
    end
  end

  # Drops the Grant bindings and Host Objects keyed by {group, _, _}.
  defp forget_group_keys(state, g) do
    %{
      state
      | bindings: Map.reject(state.bindings, &match?({{^g, _, _}, _}, &1)),
        objects: Map.reject(state.objects, &match?({{^g, _, _}, _}, &1))
    }
  end

  # A restore's Grant for one Script's name, or nil to restore it revoked.
  # The musical clock re-binds to the restored Group's own, never the
  # caller's Grants.
  defp rebind(%{restoring_clock: clock}, _script, @musical_clock), do: clock

  defp rebind(state, script, name) do
    me = self()

    grant =
      case state.restoring do
        fun when is_function(fun, 2) -> fun.(script, name)
        %{} = grants -> grants[{script, name}]
        _ -> nil
      end

    with %Grant{owner: ^me} <- grant, do: grant, else: (_ -> nil)
  end

  # Maps a Grant's binding to its Segment Coordinator once, at creation.
  defp coordinator(%Capability{coordinator: nil}, _binding), do: {:ok, nil}

  defp coordinator(%Capability{coordinator: map, name: name}, binding) do
    case Capability.hook(map, [binding]) do
      {module, fun} = hook when is_atom(module) and is_atom(fun) -> {:ok, hook}
      hook when is_function(hook, 2) -> {:ok, hook}
      other -> {:error, %HostError{code: "invalid value", detail: "#{name} coordinator returned #{inspect(other)}"}}
    end
  rescue
    e -> {:error, %HostError{code: "invalid value", detail: Exception.message(e)}}
  end

  # Equal coordinator terms get one name, so their Grants share a participant.
  defp name_coordinator(state, fields, nil), do: {fields, state}

  defp name_coordinator(state, fields, coordinator) do
    id = Map.get_lazy(state.coordinators, coordinator, fn -> "ex-coordinator-#{map_size(state.coordinators) + 1}" end)
    {Map.put(fields, "coordinator", id), put_in(state.coordinators[coordinator], id)}
  end

  @phases %{"begin" => :begin, "commit" => :commit, "rollback" => :rollback}
  @statuses [:ok, :failed, :unknown]

  # A Segment lifecycle crossing goes to the first enrolled Grant's
  # coordinator, or else its Capability's effect hook. Anything but a status it returns is `unknown`.
  defp effect(state, g, need) do
    script = need["script"]
    grants = Enum.map(need["grants"] || [need["grant"]], &{&1, state.bindings[{g, script, &1}]})

    with %Grant{} = grant <- state.bindings[{g, script, need["grant"]}],
         %Capability{} = capability <- state.capabilities[grant.capability],
         hook when hook != nil <- grant.coordinator || capability.effect do
      effect = %Effect{
        group: %Group{owner: self(), name: g},
        script: script,
        run: need["run"],
        segment: need["segment"],
        phase: @phases[need["phase"]],
        grant: need["grant"],
        binding: grant.binding,
        grants: Enum.map(grants, fn {name, grant} -> {name, grant && grant.binding} end),
        coordinator: need["coordinator"],
        now: need["now"]
      }

      {result, state} = hook(state, g, hook, [effect.phase, effect], capability.timeout)

      case result do
        {:ok, status} when status in @statuses ->
          {%{"status" => Atom.to_string(status)}, state}

        {:ok, {status, detail}} when status in @statuses ->
          {%{"status" => Atom.to_string(status), "detail" => to_string(detail)}, state}

        {:ok, other} ->
          {%{"status" => "unknown", "detail" => "unexpected result #{inspect(other)}"}, state}

        {:error, detail} ->
          {%{"status" => "unknown", "detail" => detail}, state}
      end
    else
      _ -> {%{"status" => "unknown", "detail" => "no lifecycle hooks for #{need["grant"]}"}, state}
    end
  end

  @reasons %{"stop" => :stop, "reload" => :reload, "revoke" => :revoke, "disable" => :disable}

  # Releasing can't be refused, so the hook's result and failures are ignored.
  defp release(state, g, need) do
    with %Grant{} = grant <- state.bindings[{g, need["script"], need["grant"]}],
         %Capability{release: hook} = capability when hook != nil <- state.capabilities[grant.capability] do
      release = %Release{
        group: %Group{owner: self(), name: g},
        script: need["script"],
        grant: need["grant"],
        binding: grant.binding,
        reason: @reasons[need["reason"]],
        now: need["now"]
      }

      {_, state} = hook(state, g, hook, [release], capability.timeout)
      state
    else
      _ -> state
    end
  end

  # A lifecycle hook runs in a Task, like a callback, and the owner waits
  # for it.
  defp hook(state, g, hook, args, timeout) do
    task = Task.Supervisor.async_nolink(state.tasks, Capability, :hook, [hook, args])

    case await_callback(state, g, task, timeout) do
      {{:ok, result}, state} -> {{:ok, result}, state}
      {{:exit, reason}, state} -> {{:error, Exception.format_exit(reason)}, state}
      {nil, state} -> {{:error, "timed out after #{timeout} ms"}, state}
    end
  end

  # Waits for a callback's Task with its need outstanding. With
  # paused-inputs-v1, the paused Group's queued inputs are admitted in receipt
  # order meanwhile, each in its own exchange; other work stays in the mailbox
  # until the exchange ends. The callback's own calls that would wait for it
  # are refused instead.
  defp await_callback(state, g, task, timeout) do
    deadline = if timeout != :infinity, do: System.monotonic_time(:millisecond) + timeout
    paused(state, g, task, deadline)
  end

  defguardp closed_group_call(groups, message)
            when is_tuple(message) and tuple_size(message) == 4 and
                   elem(message, 0) == :group and
                   not is_map_key(groups, elem(message, 1))

  defguardp paused_object_admissible(kinds, op)
            when is_tuple(op) and tuple_size(op) == 5 and elem(op, 0) == :object and
                   is_struct(elem(op, 1), ObjectKind) and
                   is_map_key(kinds, :erlang.map_get(:name, elem(op, 1)))

  defguardp paused_group_admissible(g, kinds, message)
            when is_tuple(message) and tuple_size(message) == 4 and
                   elem(message, 0) == :group and
                   elem(message, 1) == g and
                   elem(message, 2) == :input and
                   (not is_tuple(elem(message, 3)) or
                      elem(elem(message, 3), 0) != :object or
                      paused_object_admissible(kinds, elem(message, 3)))

  defp paused(state, g, %Task{pid: pid, ref: ref} = task, deadline) do
    wait = if deadline, do: max(0, deadline - System.monotonic_time(:millisecond)), else: :infinity
    mine = if state.paused_inputs, do: Map.filter(state.deferred, &match?({_, {^g, _}}, &1)), else: %{}
    kinds = state.kinds
    open? = state.paused_inputs

    receive do
      {^ref, result} ->
        Process.demonitor(ref, [:flush])
        {{:ok, result}, state}

      {:DOWN, ^ref, :process, _, reason} ->
        {{:exit, reason}, state}

      {:"$gen_call", {^pid, _} = from, message} ->
        paused(admit(state, g, from, message, true), g, task, deadline)

      {:"$gen_call", from, message} when open? and paused_group_admissible(g, kinds, message) ->
        paused(admit(state, g, from, message, false), g, task, deadline)

      {:"$gen_call", from, {:settle, r, _} = message} when open? and is_map_key(mine, r) ->
        paused(admit(state, g, from, message, false), g, task, deadline)
    after
      wait ->
        {Task.shutdown(task, :brutal_kill), state}
    end
  end

  @local [:versions, :memory]

  defp admit(state, g, from, message, callback?) do
    refusal =
      cond do
        closed_group_call(state.groups, message) ->
          nil

        message in @local or (is_tuple(message) and elem(message, 0) in [:release, :await, :release_pending]) ->
          nil

        not state.paused_inputs ->
          %HostError{code: "reentrant call", detail: "talk.wasm lacks #{@paused_inputs}"}

        callback? and not admissible?(state, g, message) ->
          %HostError{code: "reentrant call", detail: "Group #{g} is paused in this callback's exchange"}

        true ->
          nil
      end

    if refusal do
      GenServer.reply(from, {:error, refusal})
      state
    else
      case handle_call(message, from, state) do
        {:reply, reply, state} ->
          GenServer.reply(from, reply)
          state

        {:noreply, state} ->
          state
      end
    end
  end

  defp admissible?(state, g, message) when paused_group_admissible(g, state.kinds, message), do: true
  defp admissible?(state, g, {:settle, r, _}), do: match?({^g, _}, state.deferred[r])
  defp admissible?(_state, _g, _message), do: false

  # Dispatch is by the Script's Grant, so the call reaches the Capability
  # that Grant is of, with its binding, whatever other Capabilities name
  # their Operations.
  defp operation(state, g, need, args) do
    with %Grant{} = grant <- state.bindings[{g, need["script"], need["grant"]}],
         true <- grant.capability == need["capability"],
         %Capability{} = capability <- state.capabilities[grant.capability],
         %{} = op <- capability.operations[need["operation"]] do
      call = %Call{
        id: need["call"],
        owner: self(),
        group: %Group{owner: self(), name: g},
        script: need["script"],
        grant: need["grant"],
        binding: grant.binding,
        capability: grant.capability,
        operation: need["operation"],
        mode: op.mode,
        now: need["now"],
        run: need["run"],
        segment: need["segment"],
        scope: need["scope"],
        delivery: need["delivery"],
        automatic: need["automatic"] == true
      }

      run(state, capability, op, decode(state, g, args), call)
    else
      _ -> {host_error("no Capability answers #{need["capability"]}.#{need["operation"]} for #{need["grant"]}"), state}
    end
  end

  defp run(state, _capability, %{mode: :suspending} = op, args, call) do
    %Task{pid: pid, ref: monitor} = Task.Supervisor.async_nolink(state.tasks, Capability, :invoke, [op, args, call])
    key = {call.group.name, call.id}

    state = %{
      state
      | calls: Map.put(state.calls, key, {:task, pid, monitor}),
        monitors: Map.put(state.monitors, monitor, key)
    }

    {%{"started" => true}, state}
  end

  defp run(state, capability, op, args, call) do
    task = Task.Supervisor.async_nolink(state.tasks, Capability, :invoke, [op, args, call])
    {outcome, state} = await_callback(state, call.group.name, task, capability.timeout)

    result =
      try do
        case outcome do
          {:ok, {:ok, value}} when op.mode == :immediate -> %{"result" => encode(state, call.group.name, value)}
          {:ok, :noreply} when op.mode == :fire_and_forget -> %{"done" => true}
          {:ok, {:error, failure}} -> %{"fail" => failure(failure)}
          {:ok, other} -> host_error("unexpected result #{inspect(other)}")
          {:exit, reason} -> host_error(Exception.format_exit(reason))
          nil -> host_error("timed out after #{capability.timeout} ms")
        end
      rescue
        error in HostError -> host_error(error.detail)
      end

    {result, state}
  end

  # Values crossing for Group g: its Function Values become handles here.
  defp ctx(state, g), do: %{owner: self(), group: g, table: state.functions}
  defp encode(state, g, term), do: Value.encode(term, ctx(state, g))
  defp decode(state, g, term), do: Value.decode(term, ctx(state, g))

  defp no_group(g), do: %HostError{code: "group closed", detail: "no open Group #{g}"}

  defp host_error(detail), do: %{"hostError" => %{"detail" => detail}}

  # A failure the callback didn't declare. The Script sees `host error`.
  defp host_failure(detail), do: %{code: "host error", message: detail}

  defp failure(code) when is_binary(code), do: %{"code" => code}

  defp failure(%{code: code} = f) do
    data = if d = f[:data], do: Value.encode(d)
    Enum.reject([{"code", code}, {"message", f[:message]}, {"data", data}], &is_nil(elem(&1, 1))) |> Map.new()
  end

  defp failure(other), do: raise(HostError, code: "invalid value", detail: "#{inspect(other)} is not a failure")

  # terminate/2 fails the waiting requests. A trap or a timeout poisons the
  # instance; nothing is retried, so a caller restores from its own save.
  defp lost(_state, reason) when reason == :timeout or elem(reason, 0) == :trap do
    Process.put(:north_talk_fault, reason)
    exit({:shutdown, :trapped})
  end

  defp lost(_state, reason), do: exit({:shutdown, {:instance_lost, reason}})

  # A failed automatic Pump, such as one out of memory under `:memory_cap`,
  # would otherwise leave the Group's requests waiting for good.
  defp fail_group_waiters(state, g, error) do
    {failed, waiters} = Map.split_with(state.waiters, fn {{wg, _}, _} -> wg == g end)

    Enum.reduce(failed, %{state | waiters: waiters}, fn
      {_, {:handle, id}}, state -> complete(state, id, {:error, error})
      {_, from}, state -> GenServer.reply(from, {:error, error}) && state
    end)
  end

  defp fail_waiters(state, error) do
    for {_, from} <- state.waiters, not match?({:handle, _}, from), do: GenServer.reply(from, {:error, error})
    for {_, h} <- state.handles, {_, from} <- h.awaiters, do: GenServer.reply(from, {:error, error})
  end

  # A handle keeps its result for every later await, until it is released.
  defp complete(state, id, result) do
    case state.handles[id] do
      nil ->
        state

      h ->
        for {_, from} <- h.awaiters, do: GenServer.reply(from, result)
        put_in(state.handles[id], %{h | result: result, awaiters: %{}})
    end
  end

  defp released(id), do: %HostError{code: "pending released", detail: inspect(id)}

  defp error(err) do
    case err["kind"] do
      "load error" -> %LoadError{diagnostics: plain(err["diagnostics"])}
      "host error" -> %HostError{code: err["code"], detail: err["detail"]}
      kind -> %HostError{code: kind}
    end
  end

  defp done({:ok, _}), do: :ok
  defp done(error), do: error

  defp ok({:ok, ok}, fun), do: {:ok, fun.(ok)}
  defp ok(error, _), do: error

  defp target(_state, _g, {:script, name}), do: %{"script" => name}
  defp target(_state, _g, name) when is_binary(name), do: %{"script" => name}

  defp target(state, g, %Object{} = o) do
    case held(state, g, o) do
      {:ok, held} -> %{"object" => held}
      {:error, error} -> raise error
    end
  end

  # An Object Kind is declared once; another Kind under its name is refused.
  defp define_kind(state, %ObjectKind{name: name} = kind) do
    case state.kinds[name] do
      ^kind ->
        {:ok, state}

      nil ->
        if kind.elements && not state.elements do
          {{:error, %HostError{code: "invalid value", detail: "talk.wasm lacks #{@elements} for #{name}'s collection"}},
           state}
        else
          case exchange(state, "define-object-kind", ObjectKind.declaration(kind)) do
            {{:ok, _}, state} -> {:ok, put_in(state.kinds[name], kind)}
            {error, state} -> {error, state}
          end
        end

      _ ->
        {{:error, %HostError{code: "invalid value", detail: "another Object Kind is named #{name}"}}, state}
    end
  end

  defp ok_kind({:ok, state}), do: {:ok, state}
  defp ok_kind({error, state}), do: {error, state}

  defp fresh(state, g, kind, id) do
    if Map.has_key?(state.objects, {g, kind, id}),
      do: {:error, %HostError{code: "duplicate object id", detail: "#{kind} #{id}"}},
      else: :ok
  end

  defp parent_field(_state, _g, nil, fields), do: {:ok, fields}

  defp parent_field(state, g, parent, fields) do
    with {:ok, held} <- held(state, g, parent), do: {:ok, Map.put(fields, "parent", held)}
  end

  # A handle this Group made; another Group's is refused.
  defp held(state, g, %Object{kind: kind, id: id, group: og}) when og == g or og == nil do
    if Map.has_key?(state.objects, {g, kind, id}),
      do: {:ok, %{"$object" => [kind, id]}},
      else: {:error, %HostError{code: "wrong group", detail: "#{kind} #{id} isn't Group #{g}'s"}}
  end

  defp held(_state, g, %Object{kind: kind, id: id}),
    do: {:error, %HostError{code: "wrong group", detail: "#{kind} #{id} isn't Group #{g}'s"}}

  defp held(_state, _g, other),
    do: {:error, %HostError{code: "invalid value", detail: "#{inspect(other)} is not a Host Object"}}

  # A load's `owner` or `objects`: one this Group doesn't hold is sent as an
  # unknown handle, which the Core refuses.
  defp object_ref(state, g, o) do
    case held(state, g, o) do
      {:ok, held} -> held
      _ -> %{"$object" => ["", ""]}
    end
  end

  defp resolve_object(state, kind, id) do
    with fun when is_function(fun, 2) <- state.resolving,
         true <- Map.has_key?(state.kinds, kind),
         {:ok, native} <- fun.(kind, id) do
      {:ok, native}
    else
      _ -> :error
    end
  end

  # A property need: a get, a set when it carries `value`, or an Object
  # Collection callback when it carries `op`. Each runs in a Task, as an
  # immediate Operation's callback does.
  defp property(state, g, need) do
    [kind_name, id] = need["object"]["$object"]
    name = need["prop"]

    with %{native: native, disposed: false} <- state.objects[{g, kind_name, id}],
         %ObjectKind{} = kind <- state.kinds[kind_name],
         {:ok, fun, args, mode} <- property_call(state, g, kind, name, need, native) do
      task = Task.Supervisor.async_nolink(state.tasks, ObjectKind, :invoke, [fun, args])
      {outcome, state} = await_callback(state, g, task, kind.timeout)

      result =
        try do
          case {mode, outcome} do
            {:set, {:ok, :ok}} -> %{"ok" => true}
            {:get, {:ok, {:ok, value}}} -> %{"value" => encode(state, g, live!(state, g, value))}
            {_, {:ok, {:error, failure}}} -> %{"fail" => failure(failure)}
            {_, {:ok, other}} -> host_error("unexpected result #{inspect(other)}")
            {_, {:exit, reason}} -> host_error(Exception.format_exit(reason))
            {_, nil} -> host_error("timed out after #{kind.timeout} ms")
          end
        rescue
          error in HostError -> host_error(error.detail)
        end

      {result, state}
    else
      {:error, detail} -> {host_error(detail), state}
      _ -> {host_error("no property #{name} on #{kind_name} #{id}"), state}
    end
  end

  defp property_call(_state, _g, %ObjectKind{elements: nil} = kind, _name, %{"op" => _}, _native),
    do: {:error, "no collection on #{kind.name}"}

  defp property_call(state, g, %ObjectKind{elements: e}, _name, %{"op" => op} = need, native) do
    selector = if Map.has_key?(need, "selector"), do: decode(state, g, need["selector"])

    case {op, selector} do
      {"count", _} -> {:ok, e.count, [native], :get}
      {"at", i} when is_integer(i) -> {:ok, e.at, [native, i], :get}
      {"find", n} when is_binary(n) -> {:ok, e.find, [native, n], :get}
      _ -> {:error, "malformed collection need #{op}"}
    end
  end

  defp property_call(state, g, %ObjectKind{} = kind, name, need, native) do
    case kind.props[name] do
      nil ->
        {:error, "no property #{name} on #{kind.name}"}

      %{set: set} when is_map_key(need, "value") ->
        if set,
          do: {:ok, set, [native, decode(state, g, need["value"])], :set},
          else: {:error, "#{name} is read-only"}

      %{get: get} ->
        {:ok, get, [native], :get}
    end
  end

  # A callback may only give live Host Objects of its own Group.
  defp live!(state, g, %Object{kind: kind, id: id} = o) do
    case state.objects[{g, kind, id}] do
      %{disposed: false} when o.group in [g, nil] -> o
      %{disposed: true} -> raise HostError, code: "invalid value", detail: "#{kind} #{id} is disposed"
      _ -> raise HostError, code: "wrong group", detail: "#{kind} #{id} isn't Group #{g}'s"
    end
  end

  defp live!(_state, _g, value), do: value

  # The Grant declarations a Library is compiled against: each defined
  # Capability under its own name, or `{grant, capability}` under another.
  defp library_declarations(state, capabilities) do
    Enum.reduce_while(capabilities, {:ok, %{}}, fn entry, {:ok, acc} ->
      {grant, name} = if is_tuple(entry), do: entry, else: {entry, entry}

      case state.capabilities[name] do
        %Capability{} = capability ->
          ops =
            Map.new(Capability.declarations(capability), fn decl ->
              {decl["name"], Map.take(decl, ["mode", "ask", "args", "command", "labels"])}
            end)

          {:cont, {:ok, Map.put(acc, grant, ops)}}

        nil ->
          {:halt, {:error, %HostError{code: "invalid value", detail: "no Capability #{name}"}}}
      end
    end)
  end

  defp identity(%Library{identity: id}), do: %{"$bytes" => id}

  # Protocol data, as plain maps: values are decoded separately.
  defp plain(%Jason.OrderedObject{values: values}), do: Map.new(values, fn {k, v} -> {k, plain(v)} end)
  defp plain(list) when is_list(list), do: Enum.map(list, &plain/1)
  defp plain(other), do: other
end
