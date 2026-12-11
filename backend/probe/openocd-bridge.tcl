# OpenOCD runs this procedure over its private subprocess pipes.
proc plotter_read_loop {} {
    set cpu [target current]
    if {[catch {poll} message]} {
        puts stdout "PLOTTER error $message"
        flush stdout
        return
    }
    set state [$cpu curstate]
    if {$state ne "running"} {
        puts stdout "PLOTTER error target state is $state"
        flush stdout
        return
    }
    puts stdout "PLOTTER ready"
    flush stdout
    while {[gets stdin line] >= 0} {
        if {$line eq "quit"} {break}
        if {![regexp {^read (0x[0-9a-f]{1,8}) (8|32) ([1-9][0-9]{0,3})$} $line match address width count]} {
            puts stdout "PLOTTER error invalid read request"
        } elseif {$count * ($width / 8) > 4096} {
            puts stdout "PLOTTER error read exceeds maximum block size"
        } elseif {[catch {$cpu read_memory $address $width $count} result]} {
            puts stdout "PLOTTER error [string map {\n { } \r { }} $result]"
        } else {
            puts stdout "PLOTTER data $result"
        }
        flush stdout
    }
}
plotter_read_loop
shutdown
