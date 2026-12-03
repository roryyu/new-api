/**
 * The settings modules of `setting/operation_setting`.
 *
 * The original implementation registers each struct into `config.GlobalConfig` from its package `init`,
 * so importing the package at all registers every config in it. These bare
 * imports are that: they exist for the registration side effect, and a later
 * area adds its own index next to this one.
 */

import './channel-affinity-setting';
import './checkin-setting';
import './general-setting';
import './log-setting';
import './monitor-setting';
import './payment-setting';
import './perf-metrics-setting';
import './performance-setting';
import './quota-setting';
import './system-task-setting';
import './token-setting';
